import { useState, useMemo, useCallback, useRef, useEffect, type ComponentProps } from 'react';
import { View, Text, ActivityIndicator, RefreshControl, Platform, Pressable, ScrollView, TextInput, useWindowDimensions } from 'react-native';
import { useLocalSearchParams, useRouter, Stack } from 'expo-router';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Typography } from '@/constants/Typography';
import { useSessions, useMachine, storage } from '@/sync/storage';
import type { PermissionMode } from '@/components/PermissionModeSelector';
import { Ionicons, FontAwesome6 } from '@expo/vector-icons';
import type { Session } from '@/sync/storageTypes';
import { machineBash, machineStopDaemon, machineUpdateMetadata } from '@/sync/ops';
import { Modal } from '@/modal';
import { hapticsLight } from '@/components/haptics';
import { showToast } from '@/components/Toast';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { isMachineOnline } from '@/utils/machineUtils';
import { sync } from '@/sync/sync';
import { useUnistyles, StyleSheet } from 'react-native-unistyles';
import { AppKeyboardAvoidingView } from '@/components/AppKeyboardAvoidingView';
import { t } from '@/text';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { machineSpawnNewSession } from '@/sync/ops';
import { resolveAbsolutePath } from '@/utils/pathUtils';
import { useDirectoryCompletions } from '@/utils/pathCompletion';
import { useCLIDetection } from '@/hooks/useCLIDetection';
import { MultiTextInput, type MultiTextInputHandle } from '@/components/MultiTextInput';
import { SessionTypeSelector } from '@/components/SessionTypeSelector';
import { createWorktree } from '@/utils/createWorktree';
import { createWorkspace, type WorkspaceRepoInput } from '@/utils/createWorkspace';
import { RepoPickerBar, type SelectedRepo } from '@/components/RepoPickerBar';
import type { RegisteredRepo } from '@/utils/workspaceRepos';
import { saveRegisteredRepos, loadRegisteredRepos } from '@/sync/repoStore';
import { randomUUID } from 'expo-crypto';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { useShallow } from 'zustand/react/shallow';
import { FolderPickerSheet } from '@/components/FolderPickerSheet';
import { BottomSheetModal } from '@gorhom/bottom-sheet';
import { getNativeHeaderTitleWidth } from '@/utils/nativeHeaderTitleWidth';
import { isRunningOnMac } from '@/utils/platform';
import { softHeaderOptions } from '@/components/navigation/softHeader';
import { EditSquareIcon } from '@/components/EditSquareIcon';
import { MODEL_MODE_DEFAULT } from 'happy-wire';
import { HeaderActionButton, NativeMenu } from '@/components/NativeMenu';
import { useOpenTerminal } from '@/hooks/useOpenTerminal';
import { SessionHistoryCard } from '@/components/SessionHistoryCard';
import { MachineIcon } from '@/components/MachineAvatar';
import { MachineAvatarPicker } from '@/components/MachineAvatarPicker';
import { MachineComputerPermissionsItem } from '@/components/MachineComputerPermissionsItem';
import { useSessionFork } from '@/hooks/useSessionFork';
import { useMachineCliUpdate } from '@/hooks/useMachineCliUpdate';
import { MachineCliGroup } from '@/components/MachineCliGroup';
import { requestCliUpdateCheck } from '@/utils/cliUpdate';
import { SessionProjectLabelsContext, useSessionProjectLabels } from '@/hooks/useSessionProjectLabel';
import { AGENT_CHOICES, resolveAgentChoice, type AgentChoice } from '@/utils/agentChoice';


function resolveSessionModeForAgent(agent: AgentChoice) {
    const lastUsed = storage.getState().sessionModeConfig.lastUsedByAgent[agent];
    return {
        permissionMode: (lastUsed?.permissionMode ?? 'default') as PermissionMode,
        modelMode: lastUsed?.modelMode ?? MODEL_MODE_DEFAULT,
        fastMode: lastUsed?.fastMode ?? false,
    };
}

// The platform's logo where it has one, as Node reports it in the machine's metadata.
function platformIcon(platform: string): ComponentProps<typeof Ionicons>['name'] {
    if (platform === 'darwin') return 'logo-apple';
    if (platform === 'linux') return 'logo-tux';
    if (platform === 'win32') return 'logo-windows';
    return 'cube-outline';
}

const styles = StyleSheet.create((theme) => ({
    cliItemHighlight: {
        backgroundColor: theme.colors.box.warning.background,
    },
    cliStatus: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    cliStatusText: {
        fontSize: 14,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    cliStatusFailed: {
        color: theme.colors.textDestructive,
    },
    cliButton: {
        minWidth: 64,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 12,
        paddingVertical: 6,
        borderRadius: 14,
        backgroundColor: theme.colors.surfaceHighest,
    },
    cliButtonPrimary: {
        backgroundColor: theme.colors.button.primary.background,
    },
    cliButtonText: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    cliButtonPrimaryText: {
        color: theme.colors.button.primary.tint,
    },
    pathInputContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 16,
    },
    pathInput: {
        flex: 1,
        borderRadius: 8,
        backgroundColor: theme.colors.input?.background ?? theme.colors.groupped.background,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        minHeight: 44,
        position: 'relative',
        paddingHorizontal: 12,
        paddingVertical: Platform.select({ web: 10, ios: 8, default: 10 }) as any,
    },
    inlineSendButton: {
        position: 'absolute',
        right: 8,
        bottom: 10,
        width: 32,
        height: 32,
        borderRadius: 16,
        justifyContent: 'center',
        alignItems: 'center',
    },
    inlineSendActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    inlineSendInactive: {
        // Use a darker neutral in light theme to avoid blending into input
        backgroundColor: Platform.select({
            ios: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
            android: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
            default: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
        }) as any,
    },
    recentSessionsContainer: {
        backgroundColor: 'transparent',
        shadowOpacity: 0,
        elevation: 0,
    },
    // The group rounds and insets the run of cards, so each one only keeps the gap below it.
    recentSessionCard: {
        marginHorizontal: 0,
        borderRadius: 0,
    },
    recentSessionCardLast: {
        marginBottom: 0,
    },
}));

export default function MachineDetailScreen() {
    const { theme } = useUnistyles();
    const { id: machineId, focus } = useLocalSearchParams<{ id: string; focus?: string }>();
    const router = useRouter();
    const { openMachine: openMachineTerminal } = useOpenTerminal();
    const sessions = useSessions();
    const machine = useMachine(machineId!);
    const cliUpdate = useMachineCliUpdate(machine);
    const listRef = useRef<ScrollView>(null);
    // Opened from an update indicator: scroll to the CLI versions group and highlight the CLIs with
    // an update, following the group while the page above it fills in.
    const focusCliUntil = useRef(focus === 'cli' ? Date.now() + 1500 : 0);
    const cliGroupY = useRef<number | null>(null);
    const [highlightCli, setHighlightCli] = useState(focus === 'cli');
    const scrollToCliGroup = useCallback(() => {
        if (Date.now() < focusCliUntil.current && cliGroupY.current !== null) listRef.current?.scrollTo({ y: cliGroupY.current, animated: true });
    }, []);
    useEffect(() => {
        if (!highlightCli) return;
        const timer = setTimeout(() => setHighlightCli(false), 2000);
        return () => clearTimeout(timer);
    }, [highlightCli]);
    const navigateToSession = useNavigateToSession();
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isStoppingDaemon, setIsStoppingDaemon] = useState(false);
    const [isRenamingMachine, setIsRenamingMachine] = useState(false);
    const [customPath, setCustomPath] = useState('');
    const [isSpawning, setIsSpawning] = useState(false);
    const inputRef = useRef<MultiTextInputHandle>(null);
    const [showAllPaths, setShowAllPaths] = useState(false);
    const [isPathInputFocused, setIsPathInputFocused] = useState(false);
    const [sessionType, setSessionType] = useState<'simple' | 'worktree'>('simple');
    const [selectedRepos, setSelectedRepos] = useState<SelectedRepo[]>([]);
    const [addDirBranchMenu, setAddDirBranchMenu] = useState<{ visible: boolean; items: ActionMenuItem[] }>({ visible: false, items: [] });
    const addDirBranchResolveRef = useRef<((value: string | undefined) => void) | null>(null);
    const folderPickerRef = useRef<BottomSheetModal>(null);
    const folderSelectHandlerRef = useRef<(path: string) => void>(() => {});
    const { width: screenWidth } = useWindowDimensions();
    const useNativeSoftHeader = Platform.OS === 'ios' && !isRunningOnMac();
    const registeredRepos = storage(useShallow((state) => state.registeredRepos[machineId!] || [])) as RegisteredRepo[];
    const cliAvailability = useCLIDetection(machineId ?? null);
    const [agentMenu, setAgentMenu] = useState<{ visible: boolean; items: ActionMenuItem[] }>({ visible: false, items: [] });

    // Have the daemon look for a new CLI if it has not in the last 10 minutes
    const machineOnline = !!machine?.active;
    const isMacMachine = machine?.metadata?.platform === 'darwin';
    useEffect(() => {
        if (machineId && machineOnline) requestCliUpdateCheck(machineId);
    }, [machineId, machineOnline]);

    // Load registered repos from server KV store on mount
    useEffect(() => {
        if (!machineId) return;
        const credentials = sync.getCredentials();
        if (!credentials) return;
        loadRegisteredRepos(credentials, machineId).then(({ repos, version }) => {
            if (repos.length > 0) {
                storage.getState().setRegisteredRepos(machineId, repos, version);
            }
        }).catch(() => { /* ignore load errors */ });
    }, [machineId]);

    // Left: back button (1), Right: edit button (1) - use larger side * 2 for symmetry
    const headerTitleMaxWidth = getNativeHeaderTitleWidth({ screenWidth, rightActionCount: 1 });
    // Variant D only

    const machineSessions = useMemo(() => {
        if (!sessions || !machineId) return [];

        return sessions.filter(item => {
            if (typeof item === 'string') return false;
            const session = item as Session;
            return session.metadata?.machineId === machineId;
        }) as Session[];
    }, [sessions, machineId]);

    const previousSessions = useMemo(() => {
        return [...machineSessions]
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 5);
    }, [machineSessions]);
    const hasMorePreviousSessions = machineSessions.length > previousSessions.length;
    const previousSessionLabels = useSessionProjectLabels(previousSessions);
    const { resumingSessionId, forkSession } = useSessionFork();

    const recentPaths = useMemo(() => {
        const paths = new Set<string>();
        machineSessions.forEach(session => {
            if (session.metadata?.path) {
                paths.add(session.metadata.path);
            }
        });
        return Array.from(paths).sort();
    }, [machineSessions]);

    const { completions: directoryCompletions } = useDirectoryCompletions({
        machineId,
        input: customPath,
        homeDir: machine?.metadata?.homeDir,
        enabled: isPathInputFocused,
    });

    const isShowingCompletions = isPathInputFocused
        && customPath.trim().length > 0
        && directoryCompletions.length > 0;

    const availableAgents = useMemo<AgentChoice[]>(() => {
        if (cliAvailability.timestamp === 0) return ['claude'];
        const agents = AGENT_CHOICES.filter((choice) => cliAvailability[choice] === true);
        return agents.length > 0 ? agents : ['claude'];
    }, [cliAvailability]);

    const pathsToShow = useMemo<string[]>(() => {
        if (isShowingCompletions) return directoryCompletions;
        const list = showAllPaths ? recentPaths : recentPaths.slice(0, 5);
        return list.map((path) => formatPathRelativeToHome(path, machine?.metadata?.homeDir));
    }, [isShowingCompletions, directoryCompletions, recentPaths, showAllPaths, machine?.metadata?.homeDir]);

    // Determine daemon status from metadata
    const daemonStatus = useMemo(() => {
        if (!machine) return 'unknown';

        // Check metadata for daemon status
        const metadata = machine.metadata as any;
        if (metadata?.daemonLastKnownStatus === 'shutting-down') {
            return 'stopped';
        }

        // Use machine online status as proxy for daemon status
        return isMachineOnline(machine) ? 'likely alive' : 'stopped';
    }, [machine]);

    const handleStopDaemon = async () => {
        // Show confirmation modal using alert with buttons
        Modal.alert(
            'Stop Daemon?',
            'You will not be able to spawn new sessions on this machine until you restart the daemon on your computer again. Your current sessions will stay alive.',
            [
                {
                    text: 'Cancel',
                    style: 'cancel'
                },
                {
                    text: 'Stop Daemon',
                    style: 'destructive',
                    onPress: async () => {
                        setIsStoppingDaemon(true);
                        try {
                            const result = await machineStopDaemon(machineId!);
                            hapticsLight(); showToast(result.message);
                            // Refresh to get updated metadata
                            await sync.refreshMachines();
                        } catch (error) {
                            Modal.alert(t('common.error'), 'Failed to stop daemon. It may not be running.');
                        } finally {
                            setIsStoppingDaemon(false);
                        }
                    }
                }
            ]
        );
    };

    // inline control below

    const handleRefresh = async () => {
        setIsRefreshing(true);
        await sync.refreshMachines();
        setIsRefreshing(false);
    };

    const handleRenameMachine = async () => {
        if (!machine || !machineId) return;

        const newDisplayName = await Modal.prompt(
            t('machine.renameMachine'),
            t('machine.renameMachineDescription'),
            {
                defaultValue: machine.metadata?.displayName || '',
                placeholder: machine.metadata?.host || t('machine.machineNamePlaceholder'),
                cancelText: t('common.cancel'),
                confirmText: t('common.rename')
            }
        );

        if (newDisplayName !== null) {
            setIsRenamingMachine(true);
            try {
                const updatedMetadata = {
                    ...machine.metadata!,
                    displayName: newDisplayName.trim() || undefined
                };
                
                await machineUpdateMetadata(
                    machineId,
                    updatedMetadata,
                    machine.metadataVersion
                );
                
                hapticsLight(); showToast(t('machine.machineRenamedSuccess'));
            } catch (error) {
                Modal.alert(
                    t('common.error'),
                    error instanceof Error ? error.message : t('machine.machineRenameFailed')
                );
                // Refresh to get latest state
                await sync.refreshMachines();
            } finally {
                setIsRenamingMachine(false);
            }
        }
    };

    const handleStartSession = useCallback(async (choice?: AgentChoice, approvedNewDirectoryCreation: boolean = false): Promise<void> => {
        if (!machine || !machineId) return;
        const { agent, qoderBuild } = choice ? resolveAgentChoice(choice) : { agent: undefined, qoderBuild: undefined };
        try {
            const pathToUse = (customPath.trim() || '~');
            if (!isMachineOnline(machine)) return;
            setIsSpawning(true);
            const absolutePath = resolveAbsolutePath(pathToUse, machine?.metadata?.homeDir);

            let actualPath = absolutePath;
            let worktreeBranchName: string | undefined;
            let workspaceRepos: Array<{ repoId?: string; path: string; basePath: string; branchName: string; targetBranch?: string; displayName?: string }> | undefined;
            let workspacePath: string | undefined;
            let repoScripts: Array<{ repoDisplayName: string; worktreePath: string; setupScript?: string; parallelSetup?: boolean; cleanupScript?: string; archiveScript?: string; devServerScript?: string }> | undefined;

            // Handle worktree creation
            if (sessionType === 'worktree') {
                if (selectedRepos.length > 0) {
                    // Multi-repo workspace creation
                    const repoInputs: WorkspaceRepoInput[] = selectedRepos.map(sr => ({
                        repo: sr.repo,
                        targetBranch: sr.targetBranch,
                    }));
                    const wsResult = await createWorkspace(machineId, repoInputs);
                    if (!wsResult.success) {
                        Modal.alert(t('common.error'), t('newSession.worktree.failed', { error: wsResult.error || 'Unknown error' }));
                        setIsSpawning(false);
                        return;
                    }
                    workspaceRepos = wsResult.repos;
                    workspacePath = wsResult.workspacePath;

                    // Build repoScripts from registered repo config
                    const allRegisteredRepos = storage.getState().registeredRepos[machineId] || [];

                    // CWD: single repo -> inside repo dir (+ defaultWorkingDir), multi repo -> workspace root
                    if (wsResult.repos.length === 1) {
                        const r = wsResult.repos[0];
                        const registered = r.repoId ? allRegisteredRepos.find(rr => rr.id === r.repoId) : undefined;
                        const subdir = registered?.defaultWorkingDir;
                        actualPath = subdir ? `${r.path}/${subdir}` : r.path;
                    } else {
                        actualPath = wsResult.workspacePath;
                    }
                    repoScripts = wsResult.repos.map(r => {
                        const registered = r.repoId ? allRegisteredRepos.find(rr => rr.id === r.repoId) : undefined;
                        return {
                            repoDisplayName: r.displayName || '',
                            worktreePath: r.path,
                            setupScript: registered?.setupScript,
                            parallelSetup: registered?.parallelSetup,
                            cleanupScript: registered?.cleanupScript,
                            archiveScript: registered?.archiveScript,
                            devServerScript: registered?.devServerScript,
                        };
                    });
                } else {
                    // Legacy single-repo worktree
                    const worktreeResult = await createWorktree(machineId, absolutePath);

                    if (!worktreeResult.success) {
                        if (worktreeResult.error === 'Not a Git repository') {
                            Modal.alert(t('common.error'), t('newSession.worktree.notGitRepo'));
                        } else {
                            Modal.alert(t('common.error'), t('newSession.worktree.failed', { error: worktreeResult.error || 'Unknown error' }));
                        }
                        setIsSpawning(false);
                        return;
                    }

                    actualPath = worktreeResult.worktreePath;
                    worktreeBranchName = worktreeResult.branchName;
                }
            }

            const sessionMode = resolveSessionModeForAgent(choice ?? 'claude');

            const result = await machineSpawnNewSession({
                machineId: machineId!,
                directory: actualPath,
                approvedNewDirectoryCreation,
                agent,
                qoderBuild,
                // Pass worktree metadata so CLI includes it in initial metadata (avoids race condition)
                ...(sessionType === 'worktree' && worktreeBranchName ? {
                    worktreeBasePath: absolutePath,
                    worktreeBranchName,
                } : {}),
                // Pass workspace metadata for multi-repo sessions
                ...(workspaceRepos ? { workspaceRepos, workspacePath, repoScripts } : {}),
            });
            switch (result.type) {
                case 'success':
                    storage.getState().updateSessionPermissionMode(result.sessionId, sessionMode.permissionMode);
                    storage.getState().setSessionFastMode(result.sessionId, sessionMode.fastMode);
                    if (sessionMode.modelMode && sessionMode.modelMode !== MODEL_MODE_DEFAULT) {
                        storage.getState().updateSessionModelMode(result.sessionId, sessionMode.modelMode);
                    }
                    sync.queueSessionModeConfigUpdate({
                        sessionId: result.sessionId,
                        agentType: choice ?? 'claude',
                        permissionMode: sessionMode.permissionMode,
                        modelMode: sessionMode.modelMode || MODEL_MODE_DEFAULT,
                        fastMode: sessionMode.fastMode,
                        includeSessionEntry: true,
                        includeLastUsed: true,
                    });
                    navigateToSession(result.sessionId);
                    break;
                case 'requestToApproveDirectoryCreation': {
                    const approved = await Modal.confirm('Create Directory?', `The directory '${result.directory}' does not exist. Would you like to create it?`, { cancelText: t('common.cancel'), confirmText: t('common.create') });
                    if (approved) {
                        await handleStartSession(choice, true);
                    }
                    break;
                }
                case 'error':
                    Modal.alert(t('common.error'), result.errorMessage);
                    break;
            }
        } catch (error) {
            let errorMessage = 'Failed to start session. Make sure the daemon is running on the target machine.';
            if (error instanceof Error && error.message) {
                errorMessage = error.message;
            }
            Modal.alert(t('common.error'), errorMessage);
        } finally {
            setIsSpawning(false);
        }
    }, [machine, machineId, customPath, sessionType, selectedRepos, navigateToSession]);

    const handleStartSessionPress = useCallback(() => {
        if (availableAgents.length <= 1) {
            void handleStartSession(availableAgents[0]);
            return;
        }

        setAgentMenu({
            visible: true,
            items: availableAgents.map((agent) => ({
                label: t(`agentInput.agent.${agent}`),
                onPress: () => {
                    setAgentMenu({ visible: false, items: [] });
                    void handleStartSession(agent);
                },
            })),
        });
    }, [availableAgents, handleStartSession]);

    const agentMenuItems = useMemo<ActionMenuItem[]>(() => availableAgents.map((agent) => ({
        label: t(`agentInput.agent.${agent}`),
        onPress: () => {
            setAgentMenu({ visible: false, items: [] });
            void handleStartSession(agent);
        },
    })), [availableAgents, handleStartSession]);

    const pastUsedRelativePath = useCallback((session: Session) => {
        if (!session.metadata) return 'unknown path';
        return formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir);
    }, []);

    /** Handle folder selected from FolderPickerSheet for "Add Repository" (registers + navigates to repo detail). */
    const handleFolderSelectedForRepo = useCallback(async (selectedPath: string) => {
        if (!machineId) return;
        const gitCheck = await machineBash(machineId, 'git rev-parse --git-dir', selectedPath);
        if (!gitCheck.success) {
            const stderr = gitCheck.stderr?.trim() || '';
            const isNotRepo = !stderr || stderr.includes('not a git repository');
            Modal.alert(t('common.error'), isNotRepo ? t('newSession.worktree.notGitRepo') : stderr);
            return;
        }
        const displayName = selectedPath.split('/').filter(Boolean).pop() || 'repo';
        const branchResult = await machineBash(machineId, 'git rev-parse --abbrev-ref HEAD', selectedPath);
        const detectedBranch = branchResult.success ? branchResult.stdout.trim() : undefined;
        const newRepo: RegisteredRepo = {
            id: randomUUID(),
            path: selectedPath,
            displayName,
            defaultTargetBranch: detectedBranch,
        };
        const currentRepos = storage.getState().registeredRepos[machineId] || [];
        const updatedRepos = [...currentRepos, newRepo];
        const version = storage.getState().registeredReposVersions[machineId] ?? -1;
        const credentials = sync.getCredentials();
        if (credentials) {
            try {
                const newVersion = await saveRegisteredRepos(credentials, machineId, updatedRepos, version);
                storage.getState().setRegisteredRepos(machineId, updatedRepos, newVersion);
            } catch {
                storage.getState().setRegisteredRepos(machineId, updatedRepos, version);
            }
        } else {
            storage.getState().setRegisteredRepos(machineId, updatedRepos, version);
        }
        router.push(`/machine/${machineId}/repo/${newRepo.id}` as any);
    }, [machineId, router]);

    const handleAddRepository = useCallback(() => {
        folderSelectHandlerRef.current = handleFolderSelectedForRepo;
        folderPickerRef.current?.present();
    }, [handleFolderSelectedForRepo]);

    /** Save defaultTargetBranch on a registered repo (fire-and-forget). */
    const persistDefaultBranch = useCallback((mId: string, repoId: string, branch: string) => {
        const latestRepos = storage.getState().registeredRepos[mId] || [];
        const updatedRepos = latestRepos.map(r =>
            r.id === repoId ? { ...r, defaultTargetBranch: branch } : r
        );
        const ver = storage.getState().registeredReposVersions[mId] ?? -1;
        const creds = sync.getCredentials();
        if (creds) {
            saveRegisteredRepos(creds, mId, updatedRepos, ver).then(nv => {
                storage.getState().setRegisteredRepos(mId, updatedRepos, nv);
            }).catch(() => {
                storage.getState().setRegisteredRepos(mId, updatedRepos, ver);
            });
        } else {
            storage.getState().setRegisteredRepos(mId, updatedRepos, ver);
        }
    }, []);

    /** Handle folder selected from FolderPickerSheet for repo picker (registers + selects + branch picker). */
    const handleFolderSelectedForPicker = useCallback(async (selectedPath: string) => {
        if (!machineId) return;
        const gitCheck = await machineBash(machineId, 'git rev-parse --git-dir', selectedPath);
        if (!gitCheck.success) {
            const stderr = gitCheck.stderr?.trim() || '';
            const isNotRepo = !stderr || stderr.includes('not a git repository');
            Modal.alert(t('common.error'), isNotRepo ? t('newSession.worktree.notGitRepo') : stderr);
            return;
        }
        const displayName = selectedPath.split('/').filter(Boolean).pop() || 'repo';

        // Register the repo permanently (same as handleAddRepository but also select it)
        let repoToSelect: RegisteredRepo;
        const currentRepos = storage.getState().registeredRepos[machineId] || [];
        const existing = currentRepos.find(r => r.path === selectedPath);
        if (existing) {
            repoToSelect = existing;
        } else {
            repoToSelect = { id: randomUUID(), path: selectedPath, displayName };
            const updatedRepos = [...currentRepos, repoToSelect];
            const version = storage.getState().registeredReposVersions[machineId] ?? -1;
            const credentials = sync.getCredentials();
            if (credentials) {
                try {
                    const newVersion = await saveRegisteredRepos(credentials, machineId, updatedRepos, version);
                    storage.getState().setRegisteredRepos(machineId, updatedRepos, newVersion);
                } catch {
                    storage.getState().setRegisteredRepos(machineId, updatedRepos, version);
                }
            } else {
                storage.getState().setRegisteredRepos(machineId, updatedRepos, version);
            }
        }

        // Fetch current branch, local branches, and remote branches in parallel
        const [currentBranchResult, localResult, remoteResult] = await Promise.all([
            machineBash(machineId, 'git rev-parse --abbrev-ref HEAD', selectedPath),
            machineBash(machineId, "git branch --list --format='%(refname:short)'", selectedPath),
            machineBash(machineId, "git branch -r --format='%(refname:short)'", selectedPath),
        ]);
        const currentBranch = currentBranchResult.success ? currentBranchResult.stdout.trim() : undefined;
        const localBranches = localResult.success && localResult.stdout.trim()
            ? localResult.stdout.trim().split('\n').filter(Boolean)
            : [];
        const remoteBranches = remoteResult.success && remoteResult.stdout.trim()
            ? remoteResult.stdout.trim().split('\n').filter(b => b && b.includes('/') && !b.endsWith('/HEAD'))
            : [];

        if (localBranches.length > 0 || remoteBranches.length > 0) {
            const selectedBranch = await new Promise<string | undefined>((resolve) => {
                addDirBranchResolveRef.current = resolve;
                const localSet = new Set(localBranches);
                const items: ActionMenuItem[] = localBranches.map(branch => ({
                    label: branch,
                    selected: branch === currentBranch,
                    onPress: () => {
                        resolve(branch);
                        setAddDirBranchMenu({ visible: false, items: [] });
                        addDirBranchResolveRef.current = null;
                    },
                }));
                for (const remote of remoteBranches) {
                    const shortName = remote.includes('/') ? remote.substring(remote.indexOf('/') + 1) : remote;
                    if (!localSet.has(shortName)) {
                        items.push({
                            label: remote,
                            onPress: () => {
                                resolve(remote);
                                setAddDirBranchMenu({ visible: false, items: [] });
                                addDirBranchResolveRef.current = null;
                            },
                            secondary: true,
                        });
                    }
                }
                setAddDirBranchMenu({ visible: true, items });
            });
            const finalBranch = selectedBranch ?? currentBranch;
            setSelectedRepos(prev => [...prev, { repo: repoToSelect, targetBranch: finalBranch }]);
            if (finalBranch) persistDefaultBranch(machineId, repoToSelect.id, finalBranch);
        } else {
            setSelectedRepos(prev => [...prev, { repo: repoToSelect, targetBranch: currentBranch }]);
            if (currentBranch) persistDefaultBranch(machineId, repoToSelect.id, currentBranch);
        }
    }, [machineId]);

    const handleAddDirectoryForPicker = useCallback(() => {
        folderSelectHandlerRef.current = handleFolderSelectedForPicker;
        folderPickerRef.current?.present();
    }, [handleFolderSelectedForPicker]);

    if (!machine) {
        return (
            <>
                <Stack.Screen
                    options={{
                        headerShown: true,
                        headerTitle: '',
                    }}
                />
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                    <Text style={[Typography.default(), { fontSize: 16, color: '#666' }]}>
                        Machine not found
                    </Text>
                </View>
            </>
        );
    }

    const metadata = machine.metadata;
    const machineName = metadata?.displayName || metadata?.host || 'unknown machine';

    const hasWorktreeRepos = sessionType === 'worktree' && selectedRepos.length > 0;
    const spawnButtonDisabled = (!hasWorktreeRepos && !customPath.trim()) || isSpawning || !isMachineOnline(machine!);
    const startSessionIcon = isSpawning ? (
        <ActivityIndicator
            size="small"
            color={theme.colors.textSecondary}
        />
    ) : (
        <Ionicons
            name="play"
            size={16}
            color={spawnButtonDisabled ? theme.colors.textSecondary : theme.colors.button.primary.tint}
            style={{ marginLeft: 1 }}
        />
    );

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    ...softHeaderOptions,
                    headerTitle: useNativeSoftHeader ? machineName : () => (
                        <View style={{ alignItems: 'center', justifyContent: 'center', maxWidth: headerTitleMaxWidth }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center', maxWidth: '100%' }}>
                                <MachineIcon
                                    machineId={machineId}
                                    size={20}
                                    style={{ marginRight: 6, flexShrink: 0 }}
                                    fallback={
                                        <Ionicons
                                            name="desktop-outline"
                                            size={18}
                                            color={theme.colors.header.tint}
                                            style={{ marginRight: 6, flexShrink: 0 }}
                                        />
                                    }
                                />
                                <Text
                                    numberOfLines={1}
                                    ellipsizeMode="tail"
                                    style={[Typography.default('semiBold'), { fontSize: 17, lineHeight: 24, color: theme.colors.header.tint, flexShrink: 1, includeFontPadding: false }]}
                                >
                                    {machineName}
                                </Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: -2 }}>
                                <View style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: 3,
                                    backgroundColor: isMachineOnline(machine) ? '#34C759' : '#999',
                                    marginRight: 4
                                }} />
                                <Text
                                    numberOfLines={1}
                                    style={[Typography.default(), { fontSize: 12, color: isMachineOnline(machine) ? '#34C759' : '#999', includeFontPadding: false }]}
                                >
                                    {isMachineOnline(machine) ? t('status.online') : t('status.offline')}
                                </Text>
                            </View>
                        </View>
                    ),
                    headerSubtitle: useNativeSoftHeader ? (isMachineOnline(machine) ? t('status.online') : t('status.offline')) : undefined,
                    headerSubtitleColor: useNativeSoftHeader ? (isMachineOnline(machine) ? '#34C759' : '#999') : undefined,
                    headerRight: () => (
                        <HeaderActionButton
                            onPress={handleRenameMachine}
                            hitSlop={10}
                            style={{
                                width: 38,
                                height: 38,
                                alignItems: 'center',
                                justifyContent: 'center',
                                opacity: isRenamingMachine ? 0.5 : 1
                            }}
                            disabled={isRenamingMachine}
                        >
                            <EditSquareIcon
                                size={24}
                                color={theme.colors.header.tint}
                            />
                        </HeaderActionButton>
                    ),
                }}
            />
            <AppKeyboardAvoidingView
                enabled={useNativeSoftHeader}
                style={{ flex: 1, backgroundColor: theme.colors.groupped.background }}
                behavior="padding"
            >
            <ItemList
                ref={listRef}
                onContentSizeChange={scrollToCliGroup}
                refreshControl={
                    <RefreshControl
                        refreshing={isRefreshing}
                        onRefresh={handleRefresh}
                    />
                }
                keyboardShouldPersistTaps="handled"
            >
                {/* Launch section */}
                {machine && (
                    <>
                        {!isMachineOnline(machine) && (
                            <ItemGroup>
                                <Item
                                    title={t('machine.offlineUnableToSpawn')}
                                    subtitle={t('machine.offlineHelp')}
                                    subtitleLines={0}
                                    showChevron={false}
                                />
                            </ItemGroup>
                        )}
                        <ItemGroup title={t('machine.launchNewSessionInDirectory')}>
                        <View style={{ opacity: isMachineOnline(machine) ? 1 : 0.5 }}>
                            <View style={{ marginHorizontal: 16, marginTop: 12, marginBottom: 4 }}>
                                <SessionTypeSelector value={sessionType} onChange={setSessionType} />
                            </View>
                            {sessionType === 'worktree' && machineId && (
                                <View style={{ marginHorizontal: 16, marginTop: 8 }}>
                                    <RepoPickerBar
                                        machineId={machineId}
                                        selectedRepos={selectedRepos}
                                        onReposChange={setSelectedRepos}
                                        onAddDirectory={handleAddDirectoryForPicker}
                                    />
                                </View>
                            )}
                            <View style={styles.pathInputContainer}>
                                <View style={[styles.pathInput, { paddingVertical: 8 }]}>
                                    <View style={hasWorktreeRepos ? { opacity: 0.5, pointerEvents: 'none' as const } : undefined}>
                                        <MultiTextInput
                                            ref={inputRef}
                                            value={hasWorktreeRepos ? '' : customPath}
                                            onChangeText={setCustomPath}
                                            onFocus={() => setIsPathInputFocused(true)}
                                            placeholder={hasWorktreeRepos ? t('machine.worktreeAutoPath') : 'Enter custom path'}
                                            maxHeight={76}
                                            paddingTop={8}
                                            paddingBottom={8}
                                            paddingRight={48}
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                        />
                                    </View>
                                    {availableAgents.length > 1 ? (
                                        // Several agents: the button opens the agent choice from itself.
                                        <NativeMenu
                                            items={agentMenuItems}
                                            disabled={spawnButtonDisabled}
                                            style={[
                                                styles.inlineSendButton,
                                                spawnButtonDisabled ? styles.inlineSendInactive : styles.inlineSendActive
                                            ]}
                                            onFallbackOpen={handleStartSessionPress}
                                        >
                                            {startSessionIcon}
                                        </NativeMenu>
                                    ) : (
                                        <Pressable
                                            onPress={handleStartSessionPress}
                                            disabled={spawnButtonDisabled}
                                            style={[
                                                styles.inlineSendButton,
                                                spawnButtonDisabled ? styles.inlineSendInactive : styles.inlineSendActive
                                            ]}
                                        >
                                            {startSessionIcon}
                                        </Pressable>
                                    )}
                                </View>
                            </View>
                            {!hasWorktreeRepos && pathsToShow.map((display, index) => {
                                const isSelected = customPath.trim() === display;
                                const isLast = index === pathsToShow.length - 1;
                                const hasShowAllToggle = !isShowingCompletions && recentPaths.length > 5;
                                const hideDivider = isLast && !hasShowAllToggle;
                                return (
                                    <Item
                                        key={display}
                                        title={display}
                                        leftElement={<Ionicons name="folder-outline" size={18} color={theme.colors.textSecondary} />}
                                        onPress={isMachineOnline(machine) ? () => {
                                            setCustomPath(display);
                                            setTimeout(() => inputRef.current?.focus(), 50);
                                        } : undefined}
                                        disabled={!isMachineOnline(machine)}
                                        selected={isSelected}
                                        showChevron={false}
                                        pressableStyle={isSelected ? { backgroundColor: theme.colors.surfaceSelected } : undefined}
                                        showDivider={!hideDivider}
                                    />
                                );
                            })}
                            {!hasWorktreeRepos && !isShowingCompletions && recentPaths.length > 5 && (
                                <Item
                                    title={showAllPaths ? t('machineLauncher.showLess') : t('machineLauncher.showAll', { count: recentPaths.length })}
                                    onPress={() => setShowAllPaths(!showAllPaths)}
                                    showChevron={false}
                                    showDivider={false}
                                    titleStyle={{
                                        textAlign: 'center',
                                        color: theme.colors.button.primary.background
                                    }}
                                />
                            )}
                        </View>
                        </ItemGroup>
                    </>
                )}

                {/* Previous Sessions (debug view) */}
                {previousSessions.length > 0 && (
                    <SessionProjectLabelsContext.Provider value={previousSessionLabels}>
                        <ItemGroup
                            // Only a list cut short says so. More stays either way: older sessions are fetched
                            // by the history page, so this machine may have more than the ones loaded here.
                            title={hasMorePreviousSessions ? t('machine.previousSessions', { count: 5 }) : t('machine.previousSessionsAll')}
                            headerAction={{
                                label: t('common.more'),
                                onPress: () => router.push({ pathname: '/session/recent', params: { machineId } }),
                            }}
                            // The rows are the session history's cards, the group's own background showing
                            // between them as it does there.
                            containerStyle={styles.recentSessionsContainer}
                        >
                            {previousSessions.map((session, index) => (
                                <SessionHistoryCard
                                    key={session.id}
                                    session={session}
                                    isResuming={resumingSessionId === session.id}
                                    onPress={() => navigateToSession(session.id)}
                                    onFork={forkSession}
                                    style={[styles.recentSessionCard, index === previousSessions.length - 1 && styles.recentSessionCardLast]}
                                />
                            ))}
                        </ItemGroup>
                    </SessionProjectLabelsContext.Provider>
                )}

                {/* Repositories */}
                <ItemGroup title={t('machine.repositories')}>
                    {registeredRepos.map(repo => {
                        const branch = repo.defaultTargetBranch;
                        const suffix = branch ? ` · ${branch}` : '';
                        const maxPathLen = 35 - suffix.length;
                        let displayPath = formatPathRelativeToHome(repo.path, metadata?.homeDir);
                        if (displayPath.length > maxPathLen && maxPathLen > 10) {
                            const tail = displayPath.slice(-Math.floor(maxPathLen * 0.6));
                            const head = displayPath.slice(0, maxPathLen - tail.length - 3);
                            displayPath = head + '...' + tail;
                        }
                        return (
                            <Item
                                key={repo.id}
                                title={repo.displayName}
                                subtitle={displayPath + suffix}
                                onPress={() => router.push(`/machine/${machineId}/repo/${repo.id}` as any)}
                            />
                        );
                    })}
                    <Item
                        title={t('machine.addRepository')}
                        onPress={handleAddRepository}
                    />
                </ItemGroup>

                {/* Machine */}
                <ItemGroup title={t('machine.machineGroup')}>
                        <MachineAvatarPicker machineId={machine.id} />
                        {isMacMachine && (
                            <MachineComputerPermissionsItem
                                machineId={machine.id}
                                machineOnline={machineOnline}
                            />
                        )}
                        <Item
                            title={t('machine.openTerminal')}
                            subtitle={t('machine.openTerminalSubtitle')}
                            icon={<FontAwesome6 name="terminal" size={23} color="#007AFF" />}
                            disabled={!isMachineOnline(machine)}
                            onPress={() => openMachineTerminal(machine.id)}
                        />
                        <Item
                            title={t('machine.host')}
                            subtitle={metadata?.host || machineId}
                            icon={<Ionicons name="globe-outline" size={29} color="#007AFF" />}
                        />
                        <Item
                            title={t('machine.machineId')}
                            subtitle={machineId}
                            subtitleStyle={{ fontFamily: 'Menlo', fontSize: 12 }}
                            icon={<Ionicons name="finger-print-outline" size={29} color="#8E8E93" />}
                        />
                        {metadata?.username && (
                            <Item
                                title={t('machine.username')}
                                subtitle={metadata.username}
                                icon={<Ionicons name="person-outline" size={29} color="#34C759" />}
                            />
                        )}
                        {metadata?.homeDir && (
                            <Item
                                title={t('machine.homeDirectory')}
                                subtitle={metadata.homeDir}
                                subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                icon={<Ionicons name="home-outline" size={29} color="#FF9500" />}
                            />
                        )}
                        {metadata?.platform && (
                            <Item
                                title={t('machine.platform')}
                                subtitle={metadata.platform}
                                icon={<Ionicons name={platformIcon(metadata.platform)} size={29} color="#AF52DE" />}
                            />
                        )}
                        {metadata?.arch && (
                            <Item
                                title={t('machine.architecture')}
                                subtitle={metadata.arch}
                                icon={<Ionicons name="hardware-chip-outline" size={29} color="#FF2D55" />}
                            />
                        )}
                        <Item
                            title={t('machine.lastSeen')}
                            subtitle={machine.activeAt ? new Date(machine.activeAt).toLocaleString() : t('machine.never')}
                            icon={<Ionicons name="time-outline" size={29} color="#30B0C7" />}
                        />
                        <Item
                            title={t('machine.metadataVersion')}
                            subtitle={String(machine.metadataVersion)}
                            icon={<Ionicons name="git-commit-outline" size={29} color="#8E8E93" />}
                        />
                </ItemGroup>

                {/* CLI versions: the happy CLI, then the agent CLIs */}
                <View onLayout={(event) => { cliGroupY.current = event.nativeEvent.layout.y; scrollToCliGroup(); }}>
                    <MachineCliGroup
                        machine={machine}
                        highlighted={highlightCli}
                        onCheck={cliUpdate.checkNow}
                        checking={cliUpdate.checking}
                        happyCliUpdatable={cliUpdate.canAutoUpdate}
                        onUpdateAllWithHappyCli={cliUpdate.openDetails}
                    >
                        {/* The daemon refreshes happyCliVersion in machine metadata on every start */}
                        {machine.metadata?.happyCliVersion ? (
                            <Item
                                title={t('cliUpdate.happyCli')}
                                subtitle={cliUpdate.update.state !== 'none'
                                    ? `${machine.metadata.happyCliVersion} → ${cliUpdate.update.version}`
                                    : machine.metadata.happyCliVersion}
                                onPress={cliUpdate.update.state === 'none' ? undefined : () => cliUpdate.openDetails()}
                                showChevron={false}
                                style={highlightCli && cliUpdate.update.state !== 'none' ? styles.cliItemHighlight : undefined}
                                rightElement={cliUpdate.update.state === 'installing' ? (
                                    <View style={styles.cliStatus}>
                                        <ActivityIndicator size={Platform.OS === 'ios' ? "small" : 16 as any} color={theme.colors.textSecondary} />
                                        <Text style={styles.cliStatusText}>{t('cliUpdate.installing')}</Text>
                                    </View>
                                ) : cliUpdate.update.state === 'queued' ? (
                                    <View style={styles.cliStatus}>
                                        <Ionicons name="time-outline" size={16} color={theme.colors.textSecondary} />
                                        <Text style={styles.cliStatusText}>{t('cliUpdate.queued')}</Text>
                                    </View>
                                ) : cliUpdate.update.state === 'failed' ? (
                                    <View style={styles.cliStatus}>
                                        <Ionicons name="alert-circle" size={18} color={theme.colors.textDestructive} />
                                        <Text style={[styles.cliStatusText, styles.cliStatusFailed]}>{t('cliUpdate.failed')}</Text>
                                    </View>
                                ) : cliUpdate.update.state === 'available' ? (
                                    <Pressable style={[styles.cliButton, styles.cliButtonPrimary]} onPress={() => cliUpdate.openDetails()} hitSlop={6}>
                                        <Text style={[styles.cliButtonText, styles.cliButtonPrimaryText]}>{t('cliUpdate.itemUpdate')}</Text>
                                    </Pressable>
                                ) : isMachineOnline(machine) ? (
                                    <Pressable style={styles.cliButton} onPress={cliUpdate.checkNow} disabled={cliUpdate.checking} hitSlop={6}>
                                        {cliUpdate.checking ? (
                                            <ActivityIndicator size={Platform.OS === 'ios' ? "small" : 16 as any} color={theme.colors.textSecondary} />
                                        ) : (
                                            <Text style={styles.cliButtonText}>{t('cliUpdate.check')}</Text>
                                        )}
                                    </Pressable>
                                ) : undefined}
                            />
                        ) : null}
                    </MachineCliGroup>
                </View>

                {/* Daemon */}
                <ItemGroup title={t('machine.daemon')}>
                        <Item
                            title={t('machine.status')}
                            detail={daemonStatus}
                            detailStyle={{
                                color: daemonStatus === 'likely alive' ? '#34C759' : '#FF9500'
                            }}
                            showChevron={false}
                        />
                        {machine.daemonState && (
                            <>
                                {machine.daemonState.pid && (
                                    <Item
                                        title={t('machine.lastKnownPid')}
                                        subtitle={String(machine.daemonState.pid)}
                                        subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                    />
                                )}
                                {machine.daemonState.httpPort && (
                                    <Item
                                        title={t('machine.lastKnownHttpPort')}
                                        subtitle={String(machine.daemonState.httpPort)}
                                        subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                    />
                                )}
                                {machine.daemonState.startedAt && (
                                    <Item
                                        title={t('machine.startedAt')}
                                        subtitle={new Date(machine.daemonState.startedAt).toLocaleString()}
                                    />
                                )}
                            </>
                        )}
                        <Item
                            title={t('machine.daemonStateVersion')}
                            subtitle={String(machine.daemonStateVersion)}
                        />
                        <Item
                            title={t('machine.stopDaemon')}
                            titleStyle={{
                                color: daemonStatus === 'stopped' ? '#999' : '#FF9500'
                            }}
                            onPress={daemonStatus === 'stopped' ? undefined : handleStopDaemon}
                            disabled={isStoppingDaemon || daemonStatus === 'stopped'}
                            rightElement={
                                isStoppingDaemon ? (
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                ) : (
                                    <Ionicons
                                        name="stop-circle"
                                        size={20}
                                        color={daemonStatus === 'stopped' ? '#999' : '#FF9500'}
                                    />
                                )
                            }
                        />
                </ItemGroup>
            </ItemList>
            </AppKeyboardAvoidingView>

            {/* Agent picker for session launch */}
            <ActionMenuModal
                visible={agentMenu.visible}
                title={t('newSession.selectAgent')}
                items={agentMenu.items}
                onClose={() => setAgentMenu({ visible: false, items: [] })}
            />

            {/* Branch picker for Add Directory flow */}
            <ActionMenuModal
                visible={addDirBranchMenu.visible}
                title={t('newSession.repos.targetBranch')}
                items={addDirBranchMenu.items}
                onClose={() => {
                    setAddDirBranchMenu({ visible: false, items: [] });
                    addDirBranchResolveRef.current?.(undefined);
                    addDirBranchResolveRef.current = null;
                }}
            />

            {/* Folder picker for Add Repository / Add Directory flows */}
            <FolderPickerSheet
                ref={folderPickerRef}
                machineId={machineId!}
                homeDir={machine?.metadata?.homeDir}
                onSelect={(path) => folderSelectHandlerRef.current(path)}
            />
        </>
    );
}
