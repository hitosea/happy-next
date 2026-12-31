import React from 'react';
import { Platform, Pressable, StyleProp, useWindowDimensions, View, ViewStyle } from 'react-native';
import * as Haptics from 'expo-haptics';
import { AntDesign, Ionicons, Octicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { useSessionMarkerColor, useSessionPinned } from '@/sync/storage';
import { getSessionName, useSessionStatus, generateCopyTitle, copySessionMetadata, copySessionModeSettings } from '@/utils/sessionUtils';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { resolveResumeMcpServers } from '@/sync/mcp/sessionMcp';
import { promptRenameSession } from '@/utils/sessionRename';
import { showToast } from './Toast';
import { useRouter } from 'expo-router';
import { t } from '@/text';
import { agentDisplayName } from '@/utils/agentChoice';
import { Modal } from '@/modal';
import { useHappyAction } from '@/hooks/useHappyAction';
import { HappyError } from '@/utils/errors';
import { beginSessionFork, endSessionFork, useSessionForking } from '@/utils/sessionForkProgress';
import { storage } from '@/sync/storage';
import { sessionLastViewedAt, sync } from '@/sync/sync';
import { leaveSharedSession } from '@/sync/apiSharing';
import {
    machineForkClaudeSession,
    machineForkCodexSession,
    machineForkGeminiSession,
    machineForkAntigravitySession,
    machineForkDeepSeekSession,
    machineForkQoderSession,
    machineSpawnNewSession,
    sessionDelete,
    sessionSetNotificationsMuted,
} from '@/sync/ops';
import { isSessionNotificationsMuted } from 'happy-wire';
import { ActionMenuModal } from './ActionMenuModal';
import { archiveAfterResume } from '@/sync/archiveSessionFromApp';
import { tryResumeSessionInPlace } from '@/sync/resumeSessionInPlace';
import { ActionMenuItem } from './ActionMenu';
import { getSessionQuickActionKinds, getSessionQuickActionSections, SessionQuickActionKind } from './sessionQuickActions';
import {
    collectUnreadDescendantSubsessions,
    hasArchivableDescendantSubsession,
    hasUnreadDescendantSubsession,
} from './subsessionTree';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { useSessionArchive } from '@/hooks/useSessionArchive';
import { SessionContextMenuPortal } from './SessionContextMenuPortal';
import { useSessionHoverCard } from './SessionHoverCard';
import { sessionHoverCard } from './sessionHoverCardController';
import { SESSION_MARKER_COLOR_VALUES, SessionColorPalette, sessionMarkerColorLabels } from './SessionColorMarker';
import { SESSION_MARKER_COLORS, type SessionMarkerColor } from '@/sync/sessionAppearance';
import { hasLiveCompletion, hasUnreadCompletionSince } from '@/utils/sessionAttention';
import { useDismissToHome } from '@/hooks/useDismissToHome';
import { shouldDismissSessionMenuOnScroll, ScrollTarget } from './sessionContextMenuScroll';
import { getDesktopPlatform } from '@/desktop/desktopWindowUtils';
import { getRevealLabelKey, revealItemInFileManager } from '@/desktop/desktopReveal';
import { useLocalMachineIds } from '@/desktop/desktopLocalMachine';
import { ContextMenuView, nativeContextMenuAvailable, type ContextMenuSection } from './ContextMenuView';

type MenuPosition = { x: number; y: number };
type ActionIconSpec =
    | { family: 'ionicons'; name: React.ComponentProps<typeof Ionicons>['name'] }
    | { family: 'antdesign'; name: React.ComponentProps<typeof AntDesign>['name'] }
    | { family: 'octicons'; name: React.ComponentProps<typeof Octicons>['name'] };
type QuickAction = {
    kind: SessionQuickActionKind;
    label: string;
    icon: ActionIconSpec;
    // The same icon as an SF Symbol, for the native iOS menu.
    sfSymbol: string;
    destructive?: boolean;
    disabled?: boolean;
    // First item of a section: the menu draws a divider above it.
    startsSection: boolean;
    onPress: () => void;
};

const MENU_WIDTH = 212;
const ITEM_HEIGHT = 42;
const MENU_PADDING = 8;
const PALETTE_HEIGHT = 46;
const ICON_SIZE = 18;
// The rule plus its margins. Counted into the menu's height so it still clamps against the
// window edge with the dividers in.
const SECTION_DIVIDER_HEIGHT = 9;

function ActionIcon({ icon, color }: { icon: ActionIconSpec; color: string }) {
    if (icon.family === 'antdesign') {
        return <AntDesign name={icon.name} size={ICON_SIZE} color={color} />;
    }
    if (icon.family === 'octicons') {
        return <Octicons name={icon.name} size={ICON_SIZE - 2} color={color} />;
    }
    return <Ionicons name={icon.name} size={ICON_SIZE} color={color} />;
}

const styles = StyleSheet.create((theme) => ({
    menu: {
        position: 'absolute',
        width: MENU_WIDTH,
        paddingTop: MENU_PADDING,
        paddingBottom: 0,
        borderRadius: 10,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 8 },
        shadowOpacity: 0.22,
        shadowRadius: 20,
        elevation: 12,
        overflow: 'hidden',
    },
    item: {
        height: ITEM_HEIGHT,
        paddingHorizontal: 12,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
    },
    itemText: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    destructiveText: {
        color: theme.colors.textDestructive,
    },
    disabled: {
        opacity: 0.45,
    },
    // Between two sections. The palette carries its own top border, so it needs no divider.
    sectionDivider: {
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
        marginVertical: 4,
    },
    // Anchors the overlay below to the row it wraps.
    highlightHost: {
        position: 'relative',
    },
    // The row the menu belongs to. The menu opens at the cursor, which can land well away from
    // the row it acts on, so the row has to say which one it is. A ring rather than a background
    // wash: a row's background already means "currently open" (`surfaceSelected`), and the two
    // states can be true of different rows at once.
    highlightOverlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        borderWidth: 2,
        borderColor: theme.colors.textLink,
        // The same hue as `textLink`, held back so the title stays legible over it.
        backgroundColor: theme.dark ? 'rgba(10, 132, 255, 0.18)' : 'rgba(0, 122, 255, 0.08)',
    },
}));

function useSessionQuickActions(session: Session) {
    const router = useRouter();
    const sessionStatus = useSessionStatus(session);
    // Revealing a folder only means something for a session spawned by the CLI on this very
    // computer; anywhere else the path is on another disk.
    const localMachineIds = useLocalMachineIds();
    const sessionMachineId = session.metadata?.machineId;
    const isLocalMachine = !!sessionMachineId && localMachineIds.has(sessionMachineId);
    // See `markSessionUnread`. Reading always lands, so only the unread direction needs a guard:
    // it rewinds both timestamps, which means the question is whether a live completion is left —
    // except on a session shared with me, whose `completionDismissedAt` is the owner's to write,
    // so there the owner's dismissal is one more thing that can leave the dot hidden.
    //
    // Mid-task is the other thing that leaves it hidden. `taskCompleted` is stamped when the CLI
    // goes idle and is never cleared, so a session running its next task still has a live
    // completion behind it — but the row is showing the pulsing mark for that task, and
    // `useSessionStatus` reports no unread completion in any of the states that pulse, so a
    // rewind here would change nothing on screen.
    const isUnread = sessionStatus.hasUnreadCompletion === true;
    const isWorking = sessionStatus.isPulsing === true;
    const canMarkUnread = hasLiveCompletion(session)
        && !isWorking
        && (!session.accessLevel || hasUnreadCompletionSince(session, 0));
    const hasUnreadSubsessions = storage((state) =>
        hasUnreadDescendantSubsession(
            session.id,
            state.sessions,
            (id) => sessionLastViewedAt.get(id) ?? 0,
        ),
    );
    const hasArchivableSubsessions = storage((state) =>
        hasArchivableDescendantSubsession(session.id, state.sessions),
    );
    const hasAnyUnread = isUnread || hasUnreadSubsessions;
    const canToggleRead = hasAnyUnread || canMarkUnread;
    const isPinned = useSessionPinned(session.id);
    const isMuted = isSessionNotificationsMuted(session);
    const forkingSession = useSessionForking(session.id);
    const dismissToHome = useDismissToHome();
    const dismissIfViewingAny = React.useCallback((sessionsToArchive: Session[]) => {
        if (sessionsToArchive.some((target) => sync.isViewingSession(target.id))) {
            dismissToHome();
        }
    }, [dismissToHome]);

    // Home first: the flip to inactive empties the composer on the session's own screen, so
    // archiving it would reflow that screen for the whole archive round trip before it pops.
    const {
        archive: handleArchive,
        archiveConfirmed: handleArchiveConfirmed,
        archiveSubsessions: handleArchiveSubsessions,
        archiveMenu,
    } = useSessionArchive(session, { beforeArchive: dismissIfViewingAny });

    const [, performDelete] = useHappyAction(async () => {
        const result = await sessionDelete(session.id);
        if (!result.success) throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
    });

    const [, performLeaveSharedSession] = useHappyAction(async () => {
        const credentials = sync.getCredentials();
        if (!credentials) throw new HappyError(t('common.error'), false);
        await leaveSharedSession(credentials, session.id);
        storage.getState().removeSharedSession(session.id);
        // Leaving takes my marks on it along, as deleting does.
        sync.clearSessionAppearance(session.id);
    });

    const handleNewSession = React.useCallback(() => {
        const params = new URLSearchParams();
        if (session.metadata?.machineId) params.set('machineId', session.metadata.machineId);
        if (session.metadata?.path) params.set('path', session.metadata.path);
        const query = params.toString();
        router.push(query ? `/new?${query}` : '/new');
    }, [router, session.metadata?.machineId, session.metadata?.path]);

    const { openSession } = useOpenTerminal();
    const handleOpenTerminal = React.useCallback(() => {
        openSession(session);
    }, [openSession, session]);

    const handleRename = React.useCallback(async () => {
        if (await promptRenameSession(session)) {
            showToast(t('sessionInfo.renameSessionSuccess'));
        }
    }, [session]);

    const handleToggleMute = React.useCallback(async () => {
        const nextMuted = !isMuted;
        try {
            await sessionSetNotificationsMuted(session.id, nextMuted);
            showToast(nextMuted ? t('sessionInfo.muteNotificationsEnabledToast') : t('sessionInfo.muteNotificationsDisabledToast'));
        } catch (error) {
            console.error('Failed to update session mute setting:', error);
            Modal.alert(t('common.error'), t('sessionInfo.muteNotificationsUpdateFailed'));
        }
    }, [isMuted, session.id]);

    const handleDelete = React.useCallback(() => {
        Modal.alert(t('sessionInfo.deleteSession'), t('sessionInfo.deleteSessionWarning'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('sessionInfo.deleteSession'), style: 'destructive', onPress: performDelete },
        ]);
    }, [performDelete]);

    const handleLeave = React.useCallback(() => {
        Modal.alert(t('sessionInfo.leaveSharedSession'), t('sessionInfo.leaveSharedSessionConfirm'), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('sessionInfo.leaveSharedSession'), style: 'destructive', onPress: performLeaveSharedSession },
        ]);
    }, [performLeaveSharedSession]);

    const handleFork = React.useCallback(async () => {
        const flavor = session.metadata?.flavor;
        const claudeSessionId = session.metadata?.claudeSessionId;
        const codexSessionId = session.metadata?.codexSessionId;
        const antigravitySessionId = session.metadata?.antigravitySessionId;
        const deepseekSessionId = session.metadata?.deepseekSessionId;
        const qoderSessionId = session.metadata?.qoderSessionId;
        const machineId = session.metadata?.machineId;
        const directory = session.metadata?.path;
        if (!machineId || !directory || (!claudeSessionId && flavor !== 'gemini' && !codexSessionId && !qoderSessionId && !antigravitySessionId && !deepseekSessionId)) return;

        const provider = agentDisplayName(flavor, session.metadata?.qoderBuild);
        const confirmed = await Modal.confirm(
            session.active ? t('sessionHistory.copyConfirmTitle') : t('sessionHistory.resumeConfirmTitle'),
            session.active
                ? t('sessionHistory.copyConfirmMessage', { provider })
                : t('sessionHistory.resumeConfirmMessage', { provider }),
            { confirmText: t('common.continue'), cancelText: t('common.cancel') },
        );
        if (!confirmed) return;

        if (!beginSessionFork(session.id)) return;
        try {
            // Resuming a disconnected or archived session revives the original sessionId in place
            // when supported; copying an active session always forks into a new session.
            if (!session.active) {
                const inPlace = await tryResumeSessionInPlace(session);
                if (inPlace.status === 'resumed') {
                    dismissToHome();
                    router.push(`/session/${inPlace.sessionId}`);
                    return;
                }
                if (inPlace.status === 'error') {
                    Modal.alert(
                        t('common.error'),
                        inPlace.reason === 'directory_not_found'
                            ? t('claudeHistory.directoryNotFound')
                            : inPlace.message || t('claudeHistory.resumeFailed'),
                    );
                    return;
                }
            }

            const originalTitle = session.metadata?.summary?.text || getSessionName(session);
            const sessionTitle = session.active ? generateCopyTitle(originalTitle) : originalTitle;
            let resumeSessionId: string | undefined;
            let agent: 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder' = 'claude';

            if (flavor === 'gemini') {
                const forkResult = await machineForkGeminiSession(machineId, session.id);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'gemini';
            } else if (flavor === 'codex' && codexSessionId) {
                const forkResult = await machineForkCodexSession(machineId, codexSessionId, { restoreArchived: !session.active });
                if (!forkResult.success || !forkResult.newFilePath) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newFilePath;
                agent = 'codex';
            } else if (flavor === 'qoder' && qoderSessionId) {
                const forkResult = await machineForkQoderSession(machineId, qoderSessionId, directory, session.metadata?.qoderBuild);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'qoder';
            } else if (flavor === 'antigravity' && antigravitySessionId) {
                const forkResult = await machineForkAntigravitySession(machineId, antigravitySessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'antigravity';
            } else if (flavor === 'deepseek' && deepseekSessionId) {
                const forkResult = await machineForkDeepSeekSession(machineId, deepseekSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
                agent = 'deepseek';
            } else if (claudeSessionId) {
                const forkResult = await machineForkClaudeSession(machineId, claudeSessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('claudeHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            }

            const mcpServers = await resolveResumeMcpServers(session.metadata?.externalContext);
            const result = await machineSpawnNewSession({
                machineId,
                directory,
                approvedNewDirectoryCreation: false,
                agent,
                qoderBuild: session.metadata?.qoderBuild,
                resumeSessionId,
                sessionTitle,
                forkedFrom: { sessionId: session.id, title: originalTitle, contextWindowSize: session.agentState?.contextWindowSize ?? undefined },
                appendSystemPrompt: buildAppendSystemPrompt(session.metadata?.externalContext),
                ...(mcpServers?.length ? { mcpServers } : {}),
                skipForkSession: true,
            });
            if (result.type === 'requestToApproveDirectoryCreation') {
                Modal.alert(t('common.error'), t('claudeHistory.directoryNotFound'));
                return;
            }
            if (result.type === 'error') {
                Modal.alert(t('common.error'), result.errorMessage || t('claudeHistory.resumeFailed'));
                return;
            }
            await sync.refreshSessions();
            await copySessionMetadata(session, result.sessionId).catch(error => console.warn('copySessionMetadata failed:', error));
            copySessionModeSettings(session, result.sessionId);
            // A resume takes the original's place, which is archived, so back leads to the list
            // rather than to the original; a copy keeps its original behind.
            if (!session.active) {
                archiveAfterResume(session);
                dismissToHome();
            }
            router.push(`/session/${result.sessionId}`);
        } catch (error) {
            console.error('Failed to fork session', error);
            Modal.alert(t('common.error'), t('claudeHistory.resumeFailed'));
        } finally {
            endSessionFork(session.id);
        }
    }, [router, session, dismissToHome]);

    const handlers: Record<SessionQuickActionKind, () => void> = {
        details: () => router.push(`/session/${session.id}/info`),
        renameSession: handleRename,
        toggleRead: () => {
            if (hasAnyUnread) {
                const unreadChildren = hasUnreadSubsessions
                    ? collectUnreadDescendantSubsessions(
                        session.id,
                        storage.getState().sessions,
                        (id) => sessionLastViewedAt.get(id) ?? 0,
                    )
                    : [];
                const idsToRead = isUnread
                    ? [session.id, ...unreadChildren.map((child) => child.id)]
                    : unreadChildren.map((child) => child.id);
                if (idsToRead.length === 1) {
                    sync.markSessionRead(idsToRead[0]);
                } else if (idsToRead.length > 1) {
                    sync.markSessionsRead(idsToRead);
                }
                return;
            }
            // Nothing can read as unread while its own screen is open, so leave it the way the
            // logo does. `markSessionUnread` stops the view being tracked first, which is what
            // makes the dot stick; this is only about not leaving someone staring at it.
            if (sync.isViewingSession(session.id)) {
                dismissToHome();
            }
            sync.markSessionUnread(session.id);
        },
        togglePin: () => sync.queueSessionPinUpdate(session.id, !isPinned),
        toggleMute: handleToggleMute,
        newSession: handleNewSession,
        terminal: handleOpenTerminal,
        revealInFileManager: () => {
            const path = session.metadata?.path;
            if (!path) return;
            void revealItemInFileManager(path).catch((error) => {
                console.warn('Failed to reveal the session folder:', error);
                showToast(t('sessionInfo.revealInFileManagerFailed'));
            });
        },
        leaveSharedSession: handleLeave,
        forkSession: handleFork,
        archiveSession: handleArchive,
        archiveSubsessions: handleArchiveSubsessions,
        deleteSession: handleDelete,
    };
    const labels: Record<SessionQuickActionKind, string> = {
        details: t('common.details'),
        renameSession: t('common.rename'),
        toggleRead: hasAnyUnread ? t('sessionInfo.markAsRead') : t('sessionInfo.markAsUnread'),
        togglePin: isPinned ? t('sessionInfo.unpinSession') : t('sessionInfo.pinSession'),
        toggleMute: isMuted ? t('sessionInfo.unmuteNotifications') : t('sessionInfo.muteNotifications'),
        newSession: t('sessionInfo.newSession'),
        terminal: t('sessionInfo.openTerminal'),
        revealInFileManager: t(getRevealLabelKey(getDesktopPlatform())),
        leaveSharedSession: t('sessionInfo.leaveSharedSession'),
        forkSession: session.active ? t('sessionInfo.copySession') : t('sessionInfo.resumeSession'),
        archiveSession: t('sessionInfo.archiveSession'),
        archiveSubsessions: t('subsession.archiveSubsessions'),
        deleteSession: t('sessionInfo.deleteSession'),
    };
    const icons: Record<SessionQuickActionKind, ActionIconSpec> = {
        details: { family: 'ionicons', name: 'information-circle-outline' },
        renameSession: { family: 'antdesign', name: 'edit' },
        toggleRead: { family: 'ionicons', name: hasAnyUnread ? 'mail-open-outline' : 'mail-unread-outline' },
        togglePin: { family: 'octicons', name: isPinned ? 'pin-slash' : 'pin' },
        toggleMute: { family: 'ionicons', name: isMuted ? 'notifications-outline' : 'notifications-off-outline' },
        newSession: { family: 'ionicons', name: 'add-circle-outline' },
        terminal: { family: 'ionicons', name: 'terminal-outline' },
        revealInFileManager: { family: 'ionicons', name: 'folder-open-outline' },
        leaveSharedSession: { family: 'ionicons', name: 'exit-outline' },
        forkSession: { family: 'ionicons', name: session.active ? 'copy-outline' : 'play-circle-outline' },
        archiveSession: { family: 'ionicons', name: 'archive-outline' },
        archiveSubsessions: { family: 'ionicons', name: 'archive-outline' },
        deleteSession: { family: 'ionicons', name: 'trash-outline' },
    };
    const sfSymbols: Record<SessionQuickActionKind, string> = {
        details: 'info.circle',
        renameSession: 'pencil',
        toggleRead: hasAnyUnread ? 'envelope.open' : 'envelope.badge',
        togglePin: isPinned ? 'pin.slash' : 'pin',
        toggleMute: isMuted ? 'bell' : 'bell.slash',
        newSession: 'plus.circle',
        terminal: 'terminal',
        revealInFileManager: 'folder',
        leaveSharedSession: 'rectangle.portrait.and.arrow.right',
        forkSession: session.active ? 'doc.on.doc' : 'play.circle',
        archiveSession: 'archivebox',
        archiveSubsessions: 'archivebox',
        deleteSession: 'trash',
    };
    const sections = getSessionQuickActionSections(getSessionQuickActionKinds({
        session,
        isConnected: sessionStatus.isConnected,
        isLocalMachine,
        hasArchivableSubsessions,
    }));
    // Flattened, with the head of every section after the first flagged so the renderer knows
    // where the dividers go.
    const actions = sections.flatMap((section, sectionIndex): QuickAction[] => section.map((kind, indexInSection) => ({
        kind,
        label: labels[kind],
        icon: icons[kind],
        sfSymbol: sfSymbols[kind],
        destructive: kind === 'leaveSharedSession' || kind === 'archiveSession' || kind === 'archiveSubsessions' || kind === 'deleteSession',
        // Every action waits while the row is being forked: the row is busy and its menu is
        // not worth reaching, least of all archive or delete on a session that is mid-copy.
        disabled: forkingSession
            || (kind === 'toggleRead' && !canToggleRead),
        startsSection: sectionIndex > 0 && indexInSection === 0,
        onPress: handlers[kind],
    })));

    return {
        actions,
        archiveConfirmed: handleArchiveConfirmed,
        archiveMenu,
    };
}

const AndroidSessionContextMenuSheet = React.memo(({ session, visible, onClose }: {
    session: Session;
    visible: boolean;
    onClose: () => void;
}) => {
    const { height } = useWindowDimensions();
    const safeArea = useSafeAreaInsets();
    const { actions, archiveMenu } = useSessionQuickActions(session);
    const markerColor = useSessionMarkerColor(session.id);
    const nativeQuickActionsMaxHeight = Math.max(
        240,
        height - safeArea.top - safeArea.bottom - 72,
    );
    const selectMarkerColor = React.useCallback((color: SessionMarkerColor | null) => {
        onClose();
        sync.queueSessionMarkerColorUpdate(session.id, color);
    }, [onClose, session.id]);
    const nativeItems = React.useMemo<ActionMenuItem[]>(() => actions.map(action => ({
        label: action.label,
        destructive: action.destructive,
        disabled: action.disabled,
        onPress: action.onPress,
    })), [actions]);

    return (
        <>
            <ActionMenuModal
                visible={visible}
                title={getSessionName(session)}
                items={nativeItems}
                onClose={onClose}
                maxHeight={nativeQuickActionsMaxHeight}
                footerContent={(
                    <SessionColorPalette
                        selectedColor={markerColor}
                        onSelect={selectMarkerColor}
                    />
                )}
            />
            {archiveMenu}
        </>
    );
});

/**
 * Android fast path: while the menu has never been opened for a row (99%+ of rows), avoid
 * subscribing to global `state.sessions` scans, window dimensions, safe area insets, hover cards,
 * and archive confirmation modals. Mount the full sheet controller lazily on first long-press.
 */
const AndroidSessionContextMenuLazy = React.memo(({ session, children, highlightShape }: {
    session: Session;
    children: React.ReactNode;
    highlightShape?: StyleProp<ViewStyle>;
}) => {
    const [menuActivated, setMenuActivated] = React.useState(false);
    const [nativeMenuVisible, setNativeMenuVisible] = React.useState(false);
    const lastLongPressAtRef = React.useRef(0);
    const handleClose = React.useCallback(() => setNativeMenuVisible(false), []);

    const child = React.isValidElement(children)
        ? React.cloneElement(children as React.ReactElement<any>, {
            onLongPress: (event: unknown) => {
                (children.props as { onLongPress?: (event: unknown) => void }).onLongPress?.(event);
                lastLongPressAtRef.current = Date.now();
                void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                setMenuActivated(true);
                setNativeMenuVisible(true);
            },
            onPress: (event: unknown) => {
                if (Date.now() - lastLongPressAtRef.current < 1_000) return;
                (children.props as { onPress?: (event: unknown) => void }).onPress?.(event);
            },
            delayLongPress: 450,
        })
        : children;

    return (
        <>
            <View style={styles.highlightHost}>
                {child}
                {nativeMenuVisible ? (
                    <View pointerEvents="none" style={[styles.highlightOverlay, highlightShape]} />
                ) : null}
            </View>
            {menuActivated ? (
                <AndroidSessionContextMenuSheet
                    session={session}
                    visible={nativeMenuVisible}
                    onClose={handleClose}
                />
            ) : null}
        </>
    );
});

function SessionContextMenuFull({ session, children, highlightShape }: {
    session: Session;
    children: React.ReactNode;
    highlightShape?: StyleProp<ViewStyle>;
}) {
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const safeArea = useSafeAreaInsets();
    const [position, setPosition] = React.useState<MenuPosition | null>(null);
    const [hoveredAction, setHoveredAction] = React.useState<SessionQuickActionKind | null>(null);
    const [nativeMenuVisible, setNativeMenuVisible] = React.useState(false);
    const menuRef = React.useRef<HTMLElement | null>(null);
    // The row this menu belongs to, as a DOM node. A scroll only invalidates the menu when it
    // moves this row — see `shouldDismissSessionMenuOnScroll`.
    const anchorRef = React.useRef<ScrollTarget>(null);
    // Stable identity: an inline callback ref is re-run on every render, which would drop the
    // anchor between commits.
    const setAnchorRef = React.useCallback((node: unknown) => {
        anchorRef.current = (node as ScrollTarget) ?? null;
    }, []);
    const lastLongPressAtRef = React.useRef(0);
    const { actions, archiveMenu, archiveConfirmed } = useSessionQuickActions(session);
    const hoverCard = useSessionHoverCard(session.id, anchorRef, archiveConfirmed);
    const markerColor = useSessionMarkerColor(session.id);
    const nativeQuickActionsMaxHeight = Math.max(
        240,
        height - safeArea.top - safeArea.bottom - 72,
    );

    const closeMenu = React.useCallback(() => {
        setPosition(null);
        setHoveredAction(null);
    }, []);

    // Whichever menu this platform opens — the floating one on web, the modal elsewhere.
    const menuOpen = position !== null || nativeMenuVisible;

    React.useEffect(() => {
        if (position === null) return;
        sessionHoverCard.setBlocked(true);
        return () => sessionHoverCard.setBlocked(false);
    }, [position]);
    // Rendered over `children` here rather than set on the row, so every list gets it without
    // having to know the menu exists. `pointerEvents: 'none'` keeps the row clickable underneath.
    const highlight = menuOpen
        ? <View pointerEvents="none" {...({ dataSet: { srAbs: 'true' } } as any)} style={[styles.highlightOverlay, highlightShape]} />
        : null;
    const forking = useSessionForking(session.id);

    const selectMarkerColor = React.useCallback((color: SessionMarkerColor | null) => {
        closeMenu();
        setNativeMenuVisible(false);
        sync.queueSessionMarkerColorUpdate(session.id, color);
    }, [closeMenu, session.id]);

    React.useEffect(() => {
        if (Platform.OS !== 'web' || position === null || typeof document === 'undefined') return;

        const isInsideMenu = (target: EventTarget | null) => (
            target instanceof Node && menuRef.current?.contains(target)
        );
        const handlePointerDown = (event: PointerEvent) => {
            if (!isInsideMenu(event.target)) closeMenu();
        };
        const handleContextMenuOutside = (event: MouseEvent) => {
            if (isInsideMenu(event.target)) {
                event.preventDefault();
                return;
            }
            // Do not prevent the event here. A session row may replace this menu,
            // while every other target should keep the browser/system menu.
            closeMenu();
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') closeMenu();
        };
        // Capture phase, so this sees scrolls from every container in the document — the chat
        // pane rewriting its own scrollTop on each streaming update included. Only a scroll that
        // moves the row the menu belongs to makes the menu stale; the rest are none of its
        // business.
        const handleScroll = (event: Event) => {
            if (shouldDismissSessionMenuOnScroll(event.target as ScrollTarget, anchorRef.current)) {
                closeMenu();
            }
        };

        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('contextmenu', handleContextMenuOutside, true);
        document.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('scroll', handleScroll, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('contextmenu', handleContextMenuOutside, true);
            document.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('scroll', handleScroll, true);
        };
    }, [closeMenu, position]);

    if (nativeContextMenuAvailable) {
        // iOS: the system context menu. Long-pressing the row lifts it with the actions beside
        // it, a tap still opens the session, and the colour marker is a row of swatches at the
        // bottom (the selected one taps off again).
        const menuSections: ContextMenuSection[] = [];
        for (const action of actions) {
            if (action.startsSection || menuSections.length === 0) {
                menuSections.push({ items: [] });
            }
            menuSections[menuSections.length - 1].items.push({
                label: action.label,
                icon: action.sfSymbol,
                destructive: action.destructive,
                disabled: action.disabled,
                onPress: action.onPress,
            });
        }
        menuSections.push({
            title: t('sessionInfo.colorMarker'),
            palette: true,
            items: SESSION_MARKER_COLORS.map((color) => ({
                label: sessionMarkerColorLabels[color](),
                icon: 'circle.fill',
                iconColor: SESSION_MARKER_COLOR_VALUES[color],
                selected: markerColor === color,
                onPress: () => selectMarkerColor(markerColor === color ? null : color),
            })),
        });

        // The system's menu does not cancel React Native's touch handling, so a finger lifted just
        // as the menu lifts the row still reaches the row as a tap and opens the session.
        // Pressability drops the `onPress` of a press it has already reported as a long press, so
        // the row is given one to report: shorter than the roughly half second the system takes to
        // lift the row, so a press that lasted until the menu appeared has passed it.
        const child = React.isValidElement(children)
            ? React.cloneElement(children as React.ReactElement<any>, {
                onLongPress: (event: unknown) => {
                    (children.props as { onLongPress?: (event: unknown) => void }).onLongPress?.(event);
                },
                delayLongPress: 350,
            })
            : children;

        return (
            <>
                <ContextMenuView
                    sections={menuSections}
                    title={t('sessionInfo.quickActions')}
                    previewShape={highlightShape}
                    style={styles.highlightHost}
                >
                    {/* Opaque for the lifted preview, in the page's colour: an active session's row
                        has no background of its own, and the preview's plate (black in the dark
                        theme, white in the light) showed through it as the row flew back. */}
                    <View style={{ backgroundColor: theme.colors.groupped.background }}>
                        {child}
                    </View>
                </ContextMenuView>
                {archiveMenu}
            </>
        );
    }

    if (Platform.OS !== 'web') {
        const child = React.isValidElement(children)
            ? React.cloneElement(children as React.ReactElement<any>, {
                onLongPress: (event: unknown) => {
                    (children.props as { onLongPress?: (event: unknown) => void }).onLongPress?.(event);
                    lastLongPressAtRef.current = Date.now();
                    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                    setNativeMenuVisible(true);
                },
                onPress: (event: unknown) => {
                    if (Date.now() - lastLongPressAtRef.current < 1_000) return;
                    (children.props as { onPress?: (event: unknown) => void }).onPress?.(event);
                },
                delayLongPress: 450,
            })
            : children;
        const nativeItems: ActionMenuItem[] = actions.map(action => ({
            label: action.label,
            destructive: action.destructive,
            disabled: action.disabled,
            onPress: action.onPress,
        }));

        return (
            <>
                <View style={styles.highlightHost}>
                    {child}
                    {highlight}
                </View>
                <ActionMenuModal
                    visible={nativeMenuVisible}
                    title={getSessionName(session)}
                    items={nativeItems}
                    onClose={() => setNativeMenuVisible(false)}
                    maxHeight={nativeQuickActionsMaxHeight}
                    footerContent={(
                        <SessionColorPalette
                            selectedColor={markerColor}
                            onSelect={selectMarkerColor}
                        />
                    )}
                />
                {archiveMenu}
            </>
        );
    }

    const dividerCount = actions.filter(action => action.startsSection).length;
    const menuHeight = actions.length * ITEM_HEIGHT + dividerCount * SECTION_DIVIDER_HEIGHT + MENU_PADDING + PALETTE_HEIGHT;
    const left = position ? Math.max(8, Math.min(position.x, width - MENU_WIDTH - 8)) : 0;
    const top = position ? Math.max(8, Math.min(position.y, height - menuHeight - 8)) : 0;
    const handleContextMenu = (event: {
        preventDefault: () => void;
        stopPropagation: () => void;
        nativeEvent: { pageX: number; pageY: number; clientX?: number; clientY?: number };
    }) => {
        event.preventDefault();
        event.stopPropagation();
        if (forking) return;
        hoverCard.dismiss();
        setHoveredAction(null);
        setPosition({
            x: event.nativeEvent.clientX ?? event.nativeEvent.pageX,
            y: event.nativeEvent.clientY ?? event.nativeEvent.pageY,
        });
    };
    const webContextMenuProps = { onContextMenu: handleContextMenu };

    return (
        <>
            <View
                {...webContextMenuProps}
                {...(hoverCard.rowProps as any)}
                {...(position === null ? ({ dataSet: { srStatic: 'true' } } as any) : ({ dataSet: { srRel: 'true' } } as any))}
                ref={setAnchorRef}
                style={styles.highlightHost}
            >
                {children}
                {highlight}
            </View>
            {position !== null && (
                <SessionContextMenuPortal>
                    <View
                        ref={(node) => { menuRef.current = node as unknown as HTMLElement | null; }}
                        pointerEvents="auto"
                        style={[styles.menu, { left, top }]}
                    >
                        {actions.map(action => (
                            <React.Fragment key={action.kind}>
                                {action.startsSection && <View style={styles.sectionDivider} />}
                                <Pressable
                                    disabled={action.disabled}
                                    onHoverIn={() => setHoveredAction(action.kind)}
                                    onHoverOut={() => setHoveredAction(current => current === action.kind ? null : current)}
                                    onPress={(event) => {
                                        event.stopPropagation?.();
                                        closeMenu();
                                        action.onPress();
                                    }}
                                    style={({ pressed }) => [
                                        styles.item,
                                        (pressed || hoveredAction === action.kind) && { backgroundColor: theme.colors.surfacePressed },
                                        action.disabled && styles.disabled,
                                    ]}
                                >
                                    <ActionIcon
                                        icon={action.icon}
                                        color={action.destructive ? theme.colors.textDestructive : theme.colors.textSecondary}
                                    />
                                    <Text style={[styles.itemText, action.destructive && styles.destructiveText]} numberOfLines={1}>
                                        {action.label}
                                    </Text>
                                </Pressable>
                            </React.Fragment>
                        ))}
                        <SessionColorPalette
                            selectedColor={markerColor}
                            onSelect={selectMarkerColor}
                            compact
                        />
                    </View>
                </SessionContextMenuPortal>
            )}
            {archiveMenu}
        </>
    );
}

/**
 * Web lazy controller: mounts `useSessionQuickActions` (with its `state.sessions` selectors,
 * archive modals, window dimensions, and action handlers) ONLY after the user actually
 * right-clicks a row or clicks archive in the hover card.
 */
const WebSessionContextMenuController = React.memo(({
    session,
    position,
    anchorRef,
    archiveRequestToken,
    onClose,
}: {
    session: Session;
    position: MenuPosition | null;
    anchorRef: React.RefObject<ScrollTarget>;
    archiveRequestToken: number;
    onClose: () => void;
}) => {
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const [hoveredAction, setHoveredAction] = React.useState<SessionQuickActionKind | null>(null);
    const menuRef = React.useRef<HTMLElement | null>(null);
    const { actions, archiveMenu, archiveConfirmed } = useSessionQuickActions(session);
    const markerColor = useSessionMarkerColor(session.id);

    const lastHandledArchiveTokenRef = React.useRef(0);
    const archiveConfirmedRef = React.useRef(archiveConfirmed);
    archiveConfirmedRef.current = archiveConfirmed;
    React.useEffect(() => {
        if (archiveRequestToken > lastHandledArchiveTokenRef.current) {
            lastHandledArchiveTokenRef.current = archiveRequestToken;
            archiveConfirmedRef.current();
        }
    }, [archiveRequestToken]);

    const closeMenu = React.useCallback(() => {
        setHoveredAction(null);
        onClose();
    }, [onClose]);

    React.useEffect(() => {
        if (position === null) return;
        sessionHoverCard.setBlocked(true);
        return () => sessionHoverCard.setBlocked(false);
    }, [position]);

    const selectMarkerColor = React.useCallback((color: SessionMarkerColor | null) => {
        closeMenu();
        sync.queueSessionMarkerColorUpdate(session.id, color);
    }, [closeMenu, session.id]);

    React.useEffect(() => {
        if (position === null || typeof document === 'undefined') return;

        const isInsideMenu = (target: EventTarget | null) => (
            target instanceof Node && menuRef.current?.contains(target)
        );
        const handlePointerDown = (event: PointerEvent) => {
            if (!isInsideMenu(event.target)) closeMenu();
        };
        const handleContextMenuOutside = (event: MouseEvent) => {
            if (isInsideMenu(event.target)) {
                event.preventDefault();
                return;
            }
            closeMenu();
        };
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') closeMenu();
        };
        const handleScroll = (event: Event) => {
            if (shouldDismissSessionMenuOnScroll(event.target as ScrollTarget, anchorRef.current)) {
                closeMenu();
            }
        };

        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('contextmenu', handleContextMenuOutside, true);
        document.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('scroll', handleScroll, true);
        return () => {
            document.removeEventListener('pointerdown', handlePointerDown, true);
            document.removeEventListener('contextmenu', handleContextMenuOutside, true);
            document.removeEventListener('keydown', handleKeyDown, true);
            window.removeEventListener('scroll', handleScroll, true);
        };
    }, [anchorRef, closeMenu, position]);

    const dividerCount = actions.filter(action => action.startsSection).length;
    const menuHeight = actions.length * ITEM_HEIGHT + dividerCount * SECTION_DIVIDER_HEIGHT + MENU_PADDING + PALETTE_HEIGHT;
    const left = position ? Math.max(8, Math.min(position.x, width - MENU_WIDTH - 8)) : 0;
    const top = position ? Math.max(8, Math.min(position.y, height - menuHeight - 8)) : 0;

    return (
        <>
            {position !== null && (
                <SessionContextMenuPortal>
                    <View
                        ref={(node) => { menuRef.current = node as unknown as HTMLElement | null; }}
                        pointerEvents="auto"
                        style={[styles.menu, { left, top }]}
                    >
                        {actions.map(action => (
                            <React.Fragment key={action.kind}>
                                {action.startsSection && <View style={styles.sectionDivider} />}
                                <Pressable
                                    disabled={action.disabled}
                                    onHoverIn={() => setHoveredAction(action.kind)}
                                    onHoverOut={() => setHoveredAction(current => current === action.kind ? null : current)}
                                    onPress={(event) => {
                                        event.stopPropagation?.();
                                        closeMenu();
                                        action.onPress();
                                    }}
                                    style={({ pressed }) => [
                                        styles.item,
                                        (pressed || hoveredAction === action.kind) && { backgroundColor: theme.colors.surfacePressed },
                                        action.disabled && styles.disabled,
                                    ]}
                                >
                                    <ActionIcon
                                        icon={action.icon}
                                        color={action.destructive ? theme.colors.textDestructive : theme.colors.textSecondary}
                                    />
                                    <Text style={[styles.itemText, action.destructive && styles.destructiveText]} numberOfLines={1}>
                                        {action.label}
                                    </Text>
                                </Pressable>
                            </React.Fragment>
                        ))}
                        <SessionColorPalette
                            selectedColor={markerColor}
                            onSelect={selectMarkerColor}
                            compact
                        />
                    </View>
                </SessionContextMenuPortal>
            )}
            {archiveMenu}
        </>
    );
});

/**
 * Web fast path: on desktop browsers the sidebar keeps dozens of session rows mounted alongside
 * the chat pane. Avoid subscribing every idle row to `state.sessions` scans, window dimensions,
 * safe area insets, and archive confirmation modals until the user actually right-clicks or
 * triggers archive from the hover card.
 */
const WebSessionContextMenuLazy = React.memo(({ session, children, highlightShape }: {
    session: Session;
    children: React.ReactNode;
    highlightShape?: StyleProp<ViewStyle>;
}) => {
    const [menuActivated, setMenuActivated] = React.useState(false);
    const [position, setPosition] = React.useState<MenuPosition | null>(null);
    const [archiveRequestToken, setArchiveRequestToken] = React.useState(0);
    const anchorRef = React.useRef<ScrollTarget>(null);
    const forking = useSessionForking(session.id);

    const requestArchiveFromHoverCard = React.useCallback(() => {
        setMenuActivated(true);
        setArchiveRequestToken((token) => token + 1);
    }, []);
    const hoverCard = useSessionHoverCard(session.id, anchorRef, requestArchiveFromHoverCard);
    const setAnchorRef = React.useCallback((node: unknown) => {
        const el = (node as ScrollTarget) ?? null;
        anchorRef.current = el;
        hoverCard.setElement(el);
    }, [hoverCard.setElement]);

    const handleClose = React.useCallback(() => {
        setPosition(null);
    }, []);

    const handleContextMenu = React.useCallback((event: {
        preventDefault: () => void;
        stopPropagation: () => void;
        nativeEvent: { pageX: number; pageY: number; clientX?: number; clientY?: number };
    }) => {
        event.preventDefault();
        event.stopPropagation();
        if (forking) return;
        hoverCard.dismiss();
        setMenuActivated(true);
        setPosition({
            x: event.nativeEvent.clientX ?? event.nativeEvent.pageX,
            y: event.nativeEvent.clientY ?? event.nativeEvent.pageY,
        });
    }, [forking, hoverCard]);

    const webContextMenuProps = React.useMemo(
        () => ({ onContextMenu: handleContextMenu }),
        [handleContextMenu],
    );

    return (
        <>
            <View
                {...webContextMenuProps}
                {...(hoverCard.rowProps as any)}
                {...(position === null ? ({ dataSet: { srStatic: 'true' } } as any) : ({ dataSet: { srRel: 'true' } } as any))}
                ref={setAnchorRef}
                style={styles.highlightHost}
            >
                {children}
                {position !== null ? (
                    // `srAbs` opts back out of the sessions list's `position: static` flattening;
                    // without it the ring falls into the flow as a thick bar under the row.
                    <View pointerEvents="none" {...({ dataSet: { srAbs: 'true' } } as any)} style={[styles.highlightOverlay, highlightShape]} />
                ) : null}
            </View>
            {menuActivated ? (
                <WebSessionContextMenuController
                    session={session}
                    position={position}
                    anchorRef={anchorRef}
                    archiveRequestToken={archiveRequestToken}
                    onClose={handleClose}
                />
            ) : null}
        </>
    );
});

export const SessionContextMenu = React.memo(function SessionContextMenu(props: {
    session: Session;
    children: React.ReactNode;
    // The row's corner radii, where the list rounds and clips its first and last rows. Left out,
    // the ring's corners are square and the clip shaves them off.
    highlightShape?: StyleProp<ViewStyle>;
}) {
    if (Platform.OS === 'web') {
        return <WebSessionContextMenuLazy {...props} />;
    }
    if (!nativeContextMenuAvailable) {
        return <AndroidSessionContextMenuLazy {...props} />;
    }
    return <SessionContextMenuFull {...props} />;
});
