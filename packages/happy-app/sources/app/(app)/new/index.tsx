import React from 'react';
import { Keyboard, View, Text, Platform, Pressable, useWindowDimensions } from 'react-native';
import { Typography } from '@/constants/Typography';
import { useShallow } from 'zustand/react/shallow';
import { useAllMachines, storage, selectSessionsData, useLocalSetting, useScheduledTask, useSession, useSessionModeLastUsed, useSetting } from '@/sync/storage';
import { Switch } from '@/components/Switch';
import { Ionicons } from '@expo/vector-icons';
import { Stack, useRouter, useLocalSearchParams } from 'expo-router';
import { useIsFocused } from '@react-navigation/native';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { useReanimatedKeyboardAnimation } from 'react-native-keyboard-controller';
import Animated, { useAnimatedStyle } from 'react-native-reanimated';
import { useSoftHeaderInset } from '@/components/navigation/softHeader';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { machineBash, machineSpawnNewSession, sessionUpdateMetadataFields } from '@/sync/ops';
import { Modal } from '@/modal';
import { sync } from '@/sync/sync';
import { archiveSessionFromApp } from '@/sync/archiveSessionFromApp';
import { showToast } from '@/components/Toast';
import { confirmUnbindReuseSessionOnEdit } from '@/components/scheduledTasks/DeleteScheduledTaskConfirmModal';
import { getArchivableReuseSession } from '@/utils/scheduledTaskSessions';
import { SessionTypeSelector } from '@/components/SessionTypeSelector';
import { createWorktree } from '@/utils/createWorktree';
import { createWorkspace, type WorkspaceRepoInput } from '@/utils/createWorkspace';
import { RepoPickerBar, type SelectedRepo } from '@/components/RepoPickerBar';
import type { RegisteredRepo } from '@/utils/workspaceRepos';
import { saveRegisteredRepos, loadRegisteredRepos } from '@/sync/repoStore';
import { getTempData, type NewSessionData } from '@/utils/tempDataStore';
import { PermissionMode, ModelMode } from '@/components/PermissionModeSelector';
import { AgentInput } from '@/components/AgentInput';
import type { MultiTextInputHandle } from '@/components/MultiTextInput';
import type { ActiveSuggestionItem } from '@/components/autocomplete/useActiveSuggestions';
import { QuickCommandsSheet } from '@/components/QuickCommandsSheet';
import { resolveNewSessionRepoKeys, type QuickCommand } from '@/utils/quickCommands';
import { StyleSheet } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { Image } from 'expo-image';
import { resolveSessionIcon } from '@/components/Avatar';
import { useCLIDetection } from '@/hooks/useCLIDetection';
import { useProjectDisplayName } from '@/hooks/useProjectDisplayName';
import { useAgentModels } from '@/hooks/useAgentModels';
import { useNewSessionAutocomplete } from '@/hooks/useNewSessionAutocomplete';
import { getSessionName } from '@/utils/sessionUtils';
import { isMachineOnline } from '@/utils/machineUtils';
import { clearNewSessionDraft, loadNewSessionDraft, saveNewSessionDraft } from '@/sync/persistence';
import { DEFAULT_ALLOWED_TYPES, useImagePicker } from '@/hooks/useImagePicker';
import { useSharedContentIntake } from '@/hooks/useSharedContentIntake';
import type { ShareTarget } from '@/share/sharedContent';
import { useFileAttachments } from '@/hooks/useFileAttachments';
import { ScheduleMessageSheet } from '@/components/ScheduleMessageSheet';
import { useInputHistory } from '@/hooks/useInputHistory';
import { rememberSentSuggestions } from '@/sync/recentSuggestions';
import { useWebFileDrop } from '@/hooks/useWebFileDrop';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { MODEL_MODE_DEFAULT, findAgentModel, isModelModeFormat, isModelModeOffered, normalizeProjectSettingsKey, parseModelMode, type MessageAttachment, type ScheduleSpec, type ScheduledTaskDooTaskActions, type ScheduledTaskExternalContext } from 'happy-wire';
import { ScheduleRuleBar, type SchedulePolicyDraft } from '@/components/scheduledTasks/ScheduleRuleBar';
import { getDeviceTimezone } from '@/components/scheduledTasks/scheduleDisplay';
import { FolderPickerSheet } from '@/components/FolderPickerSheet';
import { BottomSheetModal } from '@gorhom/bottom-sheet';
import { handleFilePasteEvent } from '@/utils/filePaste';
import { splitComposerFiles } from '@/utils/fileDrop';
import { getDooTaskProjectId, getRecentDooTaskProjectConfig } from '@/utils/dootaskSessionDefaults';
import { AGENT_CHOICES, agentChoiceOf, agentDisplayName, isAgentChoice, resolveAgentChoice, type AgentChoice, type AgentType, type QoderBuild } from '@/utils/agentChoice';
import { getCompactBlockReason } from '@/utils/compactCommandGate';
import { buildAppendSystemPrompt } from '@/sync/prompt/systemPrompt';
import { useAuth } from '@/auth/AuthContext';
import { useDooTaskConnection, useGitHubConnection } from '@/hooks/useConnectedIntegrations';
import { McpIcon } from '@/components/McpIcon';
import { resolveSessionMcpServers } from '@/sync/mcp/sessionMcp';
import {
    initNewSessionMcpDraft,
    setNewSessionMcpDooTaskLocked,
    useNewSessionMcpDraft,
} from '@/sync/mcp/newSessionMcpDraft';
import {
    buildProjectSettingsHref,
    getProjectManagedSettings,
    hasProjectSessionOverrides,
} from '@/utils/projectSettings';
import {
    computeNextMcpMemoryWithProjectOverrides,
    mergeProjectSpawnEnvVars,
    resolveProjectDefaultAgent,
    resolveProjectDefaultModelMode,
    resolveProjectDefaultPermissionMode,
    resolveProjectMcpDraft,
} from '@/utils/projectSessionDefaults';

const HEADER_LEADING_ACTION_MARGIN = Platform.OS === 'web' ? 8 : 4;

// Simple temporary state for passing selections back from picker screens
let onMachineSelected: (machineId: string) => void = () => { };

export const callbacks = {
    onMachineSelected: (machineId: string) => {
        onMachineSelected(machineId);
    }
}

// Constant, so the intake's target doesn't change between renders
const SHARE_TARGET_NEW: ShareTarget = { type: 'new' };

const isConcreteSessionMachineTab = (tab: string | null): tab is string => {
    return !!tab && tab !== 'all' && tab !== 'shared' && tab !== 'sharedByMe';
};

function sessionAgentChoice(flavor: string | null | undefined, qoderBuild?: QoderBuild | null): AgentChoice {
    const normalized = flavor === 'openai' || flavor === 'gpt' ? 'codex' : (flavor || 'claude');
    if (normalized === 'qodercn') return 'qodercn';
    if (isAgentChoice(normalized)) {
        return normalized === 'qoder' ? agentChoiceOf('qoder', qoderBuild) : normalized;
    }
    return 'claude';
}

function validPermissionModesForAgent(agent: AgentType): PermissionMode[] {
    switch (agent) {
        case 'codex': return ['default', 'read-only', 'on-failure', 'full-auto'];
        case 'gemini': return ['default', 'auto_edit', 'plan', 'yolo'];
        case 'qoder': return ['default', 'acceptEdits', 'auto', 'yolo'];
        case 'antigravity': return ['default', 'acceptEdits', 'auto', 'plan', 'yolo'];
        case 'deepseek': return ['default', 'read-only', 'plan', 'yolo'];
        default: return ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
    }
}

// Helper function to get the most recent path for a machine
// Returns the path from the most recently CREATED session for this machine
const getRecentPathForMachine = (machineId: string | null, recentPaths: Array<{ machineId: string; path: string }>): string => {
    if (!machineId) return '';

    const machine = storage.getState().machines[machineId];
    const defaultPath = machine?.metadata?.homeDir || '';

    // Get all sessions for this machine, sorted by creation time (most recent first)
    const sessions = Object.values(storage.getState().sessions);
    const pathsWithTimestamps: Array<{ path: string; timestamp: number }> = [];

    sessions.forEach(session => {
        if (session.metadata?.machineId === machineId && session.metadata?.path) {
            pathsWithTimestamps.push({
                path: session.metadata.path,
                timestamp: session.createdAt // Use createdAt, not updatedAt
            });
        }
    });

    // Sort by creation time (most recently created first)
    pathsWithTimestamps.sort((a, b) => b.timestamp - a.timestamp);

    // Return the most recently created session's path, or default
    return pathsWithTimestamps[0]?.path || defaultPath;
};

const styles = StyleSheet.create(() => ({
    container: {
        flex: 1,
        justifyContent: Platform.OS === 'web' ? 'center' : 'flex-end',
    },
}));

function NewSessionWizard() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const safeArea = useSafeAreaInsets();
    // The soft header sits over this screen. The layout pads its own top by its height rather
    // than letting UIKit inset the scroll view: the whole column is translated with the keyboard,
    // and a transformed scroll view would keep having its safe-area inset recomputed mid-animation.
    const softHeaderInset = useSoftHeaderInset();
    const { height: kbHeight, progress: kbProgress } = useReanimatedKeyboardAnimation();
    const animatedInputStyle = useAnimatedStyle(() => ({
        transform: [{ translateY: kbHeight.value + safeArea.bottom * kbProgress.value }],
    }), [safeArea.bottom]);
    const {
        prompt,
        dataId,
        machineId: machineIdParam,
        path: pathParam,
        mode: modeParam,
        editScheduledTaskId,
        reuseSessionId: reuseSessionIdParam,
    } = useLocalSearchParams<{
        prompt?: string;
        dataId?: string;
        machineId?: string;
        path?: string;
        mode?: string;
        editScheduledTaskId?: string;
        reuseSessionId?: string;
    }>();

    const editingScheduledTask = useScheduledTask(editScheduledTaskId ?? '');
    const reuseSourceSession = useSession(reuseSessionIdParam ?? '');
    const initialScheduleEntry = modeParam === 'schedule' || !!editScheduledTaskId || !!reuseSessionIdParam;
    const [composerMode, setComposerMode] = React.useState<'session' | 'schedule'>(
        initialScheduleEntry ? 'schedule' : 'session',
    );
    const isScheduleMode = composerMode === 'schedule';
    const [boundReuseSessionId, setBoundReuseSessionId] = React.useState<string | null>(() =>
        reuseSessionIdParam && !editScheduledTaskId ? reuseSessionIdParam : null,
    );
    const [reuseHydrated, setReuseHydrated] = React.useState(false);
    const [scheduleSpec, setScheduleSpec] = React.useState<ScheduleSpec>(() =>
        editingScheduledTask?.scheduleSpec
        ?? { kind: 'daily', hour: 9, minute: 0, weekdaysOnly: true },
    );
    const [scheduleTimezone, setScheduleTimezone] = React.useState<string>(() =>
        editingScheduledTask?.timezone || getDeviceTimezone(),
    );
    const [schedulePolicies, setSchedulePolicies] = React.useState<SchedulePolicyDraft>(() => {
        const initialSpec = editingScheduledTask?.scheduleSpec
            ?? { kind: 'daily' as const, hour: 9, minute: 0, weekdaysOnly: true };
        return {
            sessionMode: editingScheduledTask?.sessionMode ?? (reuseSessionIdParam ? 'reuse' : 'new'),
            offlinePolicy: editingScheduledTask?.offlinePolicy ?? 'catch_up',
            overlapPolicy: editingScheduledTask?.overlapPolicy ?? 'skip',
            notifyPolicy: editingScheduledTask?.notifyPolicy
                ?? (initialSpec.kind === 'once' ? 'always' : 'on_error'),
        };
    });
    // Notify policy defaults to 'always' for one-shot tasks and 'on_error' for recurring tasks,
    // following the schedule kind until the user explicitly chooses a different value.
    const handleScheduleSpecChange = React.useCallback((nextSpec: ScheduleSpec) => {
        if (scheduleSpec.kind !== nextSpec.kind) {
            const prevDefault = scheduleSpec.kind === 'once' ? 'always' : 'on_error';
            const nextDefault = nextSpec.kind === 'once' ? 'always' : 'on_error';
            setSchedulePolicies((prev) => (
                prev.notifyPolicy === prevDefault
                    ? { ...prev, notifyPolicy: nextDefault }
                    : prev
            ));
        }
        setScheduleSpec(nextSpec);
    }, [scheduleSpec.kind]);
    const [linkedDooTaskContext, setLinkedDooTaskContext] = React.useState<ScheduledTaskExternalContext | null>(() => {
        const ctx = editingScheduledTask?.envelope?.externalContext;
        return ctx?.source === 'dootask' ? ctx : null;
    });
    const [dooTaskActionsDraft, setDooTaskActionsDraft] = React.useState(() => ({
        postSummaryToChat: editingScheduledTask?.envelope?.dootaskActions?.postSummaryToChat ?? true,
        createTaskOnIssue: !!editingScheduledTask?.envelope?.dootaskActions?.createTaskOnIssue,
        autoPauseWhenCompleted: editingScheduledTask?.envelope?.dootaskActions?.autoPauseWhenCompleted ?? true,
    }));
    const [showDooTaskActions, setShowDooTaskActions] = React.useState(false);
    const [externalContextDismissed, setExternalContextDismissed] = React.useState(false);

    // Try to get data from temporary store first
    const tempSessionData = React.useMemo(() => {
        if (dataId) {
            return getTempData<NewSessionData>(dataId);
        }
        return null;
    }, [dataId]);
    const activeTempData = externalContextDismissed ? null : tempSessionData;

    // Load persisted draft state (survives remounts/screen navigation).
    // Skip loading instant-session draft when creating or editing a scheduled task.
    const persistedDraft = React.useRef(initialScheduleEntry ? null : loadNewSessionDraft()).current;

    // Settings and state
    const auth = useAuth();
    const { isDootaskConnected, dootaskProfile } = useDooTaskConnection();
    const { isGitHubConnected } = useGitHubConnection();
    const recentMachinePaths = useSetting('recentMachinePaths');
    const lastUsedAgent = useSetting('lastUsedAgent');
    const customMcpServers = useSetting('customMcpServers');
    const lastUsedSessionMcpDooTask = useSetting('lastUsedSessionMcpDooTask');
    const lastUsedSessionMcpGitHub = useSetting('lastUsedSessionMcpGitHub');
    const lastUsedSessionMcpIds = useSetting('lastUsedSessionMcpIds');
    const projectSettings = useSetting('projectSettings');
    const sessionListSelectedTab = useLocalSetting('sessionListSelectedTab');

    // Session MCP settings (remembered from the last normal session; locked ON when entered from a DooTask task)
    const isDooTaskTaskEntry = activeTempData?.externalContext?.source === 'dootask';
    const mcpDraft = useNewSessionMcpDraft();

    const effectiveDooTaskMcpEnabled = isDootaskConnected && (isDooTaskTaskEntry || mcpDraft.dootaskEnabled);
    const effectiveGitHubMcpEnabled = isGitHubConnected && mcpDraft.githubEnabled;

    const enabledMcpCount = React.useMemo(() => {
        let count = 0;
        if (effectiveDooTaskMcpEnabled) count += 1;
        if (effectiveGitHubMcpEnabled) count += 1;
        const enabledSet = new Set(mcpDraft.enabledCustomIds);
        for (const srv of customMcpServers) {
            if (enabledSet.has(srv.id)) count += 1;
        }
        return count;
    }, [effectiveDooTaskMcpEnabled, effectiveGitHubMcpEnabled, mcpDraft.enabledCustomIds, customMcpServers]);

    const machines = useAllMachines();
    const dooTaskProjectId = React.useMemo(() => getDooTaskProjectId(tempSessionData), [tempSessionData]);
    const machineIds = React.useMemo(() => new Set(machines.map(machine => machine.id)), [machines]);
    // Subscribes to the derived machine and path only: holding the session list itself re-rendered this
    // page, and the input under it, on every update of any session.
    const dooTaskProjectRecentConfig = storage(useShallow((state) => getRecentDooTaskProjectConfig(
        dooTaskProjectId,
        selectSessionsData(state),
        machineIds,
    )));

    // The picker offers Qoder and Qoder CN as two agents; underneath both are the `qoder` flavor on a build.
    const [agentChoice, setAgentChoice] = React.useState<AgentChoice>(() => {
        // Check if agent type was provided in temp data
        if (tempSessionData?.agentType) {
            return tempSessionData.agentType;
        }
        return isAgentChoice(lastUsedAgent) ? lastUsedAgent : 'claude';
    });
    const { agent: agentType, qoderBuild } = resolveAgentChoice(agentChoice);
    // Modes are remembered per choice, so Qoder and Qoder CN keep their own models
    const lastUsedSessionMode = useSessionModeLastUsed(agentChoice);
    const manualPermissionModeByAgentRef = React.useRef<Partial<Record<AgentChoice, PermissionMode>>>({});
    const manualModelModeByAgentRef = React.useRef<Partial<Record<AgentChoice, ModelMode>>>({});
    const hasManualAgentSelectionRef = React.useRef(false);
    const appliedProjectDefaultAgentRef = React.useRef(false);

    // Persist explicit user agent changes without polluting global lastUsedAgent when auto-selected by project defaults
    const handleAgentChange = React.useCallback((choice: AgentChoice) => {
        hasManualAgentSelectionRef.current = true;
        appliedProjectDefaultAgentRef.current = false;
        setAgentChoice(choice);
        if (isScheduleMode || editScheduledTaskId) return;
        if (storage.getState().settings.lastUsedAgent === choice) return;
        sync.applySettings({ lastUsedAgent: choice });
    }, [isScheduleMode, editScheduledTaskId]);

    const [sessionType, setSessionType] = React.useState<'simple' | 'worktree'>(persistedDraft?.sessionType || 'simple');
    const [selectedRepos, setSelectedRepos] = React.useState<SelectedRepo[]>([]);
    const [addDirBranchMenu, setAddDirBranchMenu] = React.useState<{ visible: boolean; items: ActionMenuItem[] }>({ visible: false, items: [] });
    const addDirBranchResolveRef = React.useRef<((value: string | undefined) => void) | null>(null);
    const folderPickerRef = React.useRef<BottomSheetModal>(null);
    const [permissionMode, setPermissionMode] = React.useState<PermissionMode>(() => {
        const mode = lastUsedSessionMode?.permissionMode;

        const validClaudeModes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
        const validCodexModes: PermissionMode[] = ['default', 'read-only', 'on-failure', 'full-auto'];
        const validGeminiModes: PermissionMode[] = ['default', 'auto_edit', 'plan', 'yolo'];
        const validQoderModes: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'yolo'];
        const validAntigravityModes: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'plan', 'yolo'];
        const validDeepSeekModes: PermissionMode[] = ['default', 'read-only', 'plan', 'yolo'];
        const validModes = agentType === 'codex' ? validCodexModes : agentType === 'gemini' ? validGeminiModes : agentType === 'qoder' ? validQoderModes : agentType === 'antigravity' ? validAntigravityModes : agentType === 'deepseek' ? validDeepSeekModes : validClaudeModes;

        if (mode && validModes.includes(mode as PermissionMode)) {
            return mode as PermissionMode;
        }
        return 'default';
    });

    // NOTE: Permission mode reset on agentType change is handled by the validation useEffect below (lines ~670-681)
    // which intelligently resets only when the current mode is invalid for the new agent type.
    // A duplicate unconditional reset here was removed to prevent race conditions.

    const [modelMode, setModelMode] = React.useState<ModelMode>(() => {
        const mode = lastUsedSessionMode?.modelMode;
        // Whether the machine still offers it is checked by the effect below once its models are known
        if (mode && isModelModeFormat(mode)) {
            return mode as ModelMode;
        }
        return MODEL_MODE_DEFAULT;
    });
    const [fastMode, setFastMode] = React.useState(() => lastUsedSessionMode?.fastMode ?? false);
    const applyManualPermissionMode = React.useCallback((mode: PermissionMode) => {
        manualPermissionModeByAgentRef.current[agentChoice] = mode;
        setPermissionMode(mode);
    }, [agentChoice]);
    const applyManualModelMode = React.useCallback((mode: ModelMode) => {
        manualModelModeByAgentRef.current[agentChoice] = mode;
        setModelMode(mode);
    }, [agentChoice]);

    // Session details state
    const tabDefaultSelectionRef = React.useRef(false);
    const hasManualMachineOrPathSelectionRef = React.useRef(false);
    const [selectedMachineId, setSelectedMachineId] = React.useState<string | null>(() => {
        if (tempSessionData?.machineId && machines.find(m => m.id === tempSessionData.machineId)) {
            return tempSessionData.machineId;
        }
        if (tempSessionData?.externalContext?.source === 'dootask') {
            return dooTaskProjectRecentConfig?.machineId ?? null;
        }
        if (dooTaskProjectRecentConfig?.machineId) {
            return dooTaskProjectRecentConfig.machineId;
        }
        // When launching from the session list, prefer the currently selected concrete machine tab.
        if (!tempSessionData && isConcreteSessionMachineTab(sessionListSelectedTab) && machines.find(m => m.id === sessionListSelectedTab)) {
            tabDefaultSelectionRef.current = true;
            return sessionListSelectedTab;
        }
        // Then try the persisted draft (saved immediately on selection).
        if (!tempSessionData && persistedDraft?.selectedMachineId && machines.find(m => m.id === persistedDraft.selectedMachineId)) {
            return persistedDraft.selectedMachineId;
        }
        if (machines.length > 0) {
            if (recentMachinePaths.length > 0) {
                for (const recent of recentMachinePaths) {
                    if (machines.find(m => m.id === recent.machineId)) {
                        return recent.machineId;
                    }
                }
            }
            return machines[0].id;
        }
        return null;
    });

    const handlePermissionModeChange = React.useCallback((mode: PermissionMode) => {
        applyManualPermissionMode(mode);
        if (isScheduleMode || editScheduledTaskId) return;
        sync.queueSessionModeConfigUpdate({
            agentType: agentChoice,
            permissionMode: mode,
            modelMode: modelMode || MODEL_MODE_DEFAULT,
            fastMode,
            includeSessionEntry: false,
            includeLastUsed: true,
        });
    }, [agentChoice, applyManualPermissionMode, modelMode, fastMode, isScheduleMode, editScheduledTaskId]);

    const handleFastModeChange = React.useCallback((enabled: boolean) => {
        setFastMode(enabled);
        if (isScheduleMode || editScheduledTaskId) return;
        sync.queueSessionModeConfigUpdate({
            agentType: agentChoice,
            permissionMode: permissionMode || 'default',
            modelMode: modelMode || MODEL_MODE_DEFAULT,
            fastMode: enabled,
            includeSessionEntry: false,
            includeLastUsed: true,
        });
    }, [agentChoice, permissionMode, modelMode, isScheduleMode, editScheduledTaskId]);

    const handleModelModeChange = React.useCallback((mode: ModelMode) => {
        applyManualModelMode(mode);
        if (isScheduleMode || editScheduledTaskId) return;
        sync.queueSessionModeConfigUpdate({
            agentType: agentChoice,
            permissionMode: permissionMode || 'default',
            modelMode: mode,
            fastMode,
            includeSessionEntry: false,
            includeLastUsed: true,
        });
    }, [agentChoice, applyManualModelMode, permissionMode, fastMode, isScheduleMode, editScheduledTaskId]);

    //
    // Path selection
    //

    const [selectedPath, setSelectedPath] = React.useState<string>(() => {
        if (tempSessionData?.path) {
            return tempSessionData.path;
        }
        if (tempSessionData?.externalContext?.source === 'dootask') {
            return dooTaskProjectRecentConfig?.path ?? '';
        }
        if (dooTaskProjectRecentConfig?.path) {
            return dooTaskProjectRecentConfig.path;
        }
        // If the machine comes from the selected session-list tab, mirror manual machine selection:
        // switch the path to that machine's most recent path instead of keeping a stale draft path.
        if (!tempSessionData && isConcreteSessionMachineTab(sessionListSelectedTab) && machines.some(m => m.id === sessionListSelectedTab)) {
            return getRecentPathForMachine(sessionListSelectedTab, recentMachinePaths);
        }
        // Then try the persisted draft (saved immediately on selection)
        if (!tempSessionData && persistedDraft?.selectedPath) {
            return persistedDraft.selectedPath;
        }
        return getRecentPathForMachine(selectedMachineId, recentMachinePaths);
    });
    const didApplyDooTaskProjectDefaultsRef = React.useRef(Boolean(dooTaskProjectRecentConfig));

    // Hydrate selectedMachineId after sync completes.
    // On page refresh, machines is [] until isDataReady flips true; the useState
    // initializer above runs before that and falls through to null, leaving the
    // UI without a machine chip and the path chip unclickable. Re-run the same
    // selection priority once machines actually arrive.
    React.useEffect(() => {
        if (selectedMachineId !== null || machines.length === 0) return;
        let pick: string | null = null;
        if (isConcreteSessionMachineTab(sessionListSelectedTab) && machines.some(m => m.id === sessionListSelectedTab)) {
            pick = sessionListSelectedTab;
            tabDefaultSelectionRef.current = true;
        } else if (persistedDraft?.selectedMachineId && machines.some(m => m.id === persistedDraft.selectedMachineId)) {
            pick = persistedDraft.selectedMachineId;
        } else {
            for (const recent of recentMachinePaths) {
                if (machines.some(m => m.id === recent.machineId)) {
                    pick = recent.machineId;
                    break;
                }
            }
            if (!pick) pick = machines[0].id;
        }
        setSelectedMachineId(pick);
        const shouldMirrorTabMachinePath = pick === sessionListSelectedTab && isConcreteSessionMachineTab(sessionListSelectedTab);
        if (!selectedPath || shouldMirrorTabMachinePath) {
            setSelectedPath(getRecentPathForMachine(pick, recentMachinePaths));
        }
    }, [machines, selectedMachineId, selectedPath, recentMachinePaths, persistedDraft, sessionListSelectedTab]);

    React.useEffect(() => {
        if (!tempSessionData || tempSessionData.externalContext?.source !== 'dootask') return;
        if (tempSessionData.machineId || tempSessionData.path) return;
        if (!dooTaskProjectRecentConfig || didApplyDooTaskProjectDefaultsRef.current) return;
        if (selectedMachineId == null) {
            setSelectedMachineId(dooTaskProjectRecentConfig.machineId);
        }
        if (!selectedPath) {
            setSelectedPath(dooTaskProjectRecentConfig.path);
        }
        didApplyDooTaskProjectDefaultsRef.current = true;
    }, [tempSessionData, dooTaskProjectRecentConfig, selectedMachineId, selectedPath]);

    const newSessionRepoPaths = React.useMemo(() => {
        if (sessionType === 'worktree' && selectedRepos.length > 0) {
            return selectedRepos.map((sr) => sr.repo.path);
        }
        return selectedPath ? [selectedPath] : [];
    }, [sessionType, selectedRepos, selectedPath]);

    const newSessionRepoKeys = storage(useShallow((state) => resolveNewSessionRepoKeys({
        githubRepo: activeTempData?.githubRepo,
        paths: newSessionRepoPaths,
        machineId: selectedMachineId,
        sessions: Object.values(state.sessions),
    })));
    const newSessionRepoKey = newSessionRepoKeys[0];

    // Worktrees aren't created until send; their source repo has the same .claude/.codex files
    const autocomplete = useNewSessionAutocomplete(
        selectedMachineId,
        sessionType === 'worktree' && selectedRepos.length > 0 ? selectedRepos[0].repo.path : selectedPath,
        agentType,
        qoderBuild,
        newSessionRepoKeys,
    );

    const inputRef = React.useRef<MultiTextInputHandle>(null);
    const [quickCommandsVisible, setQuickCommandsVisible] = React.useState(false);
    const handleOpenQuickCommands = React.useCallback(() => {
        inputRef.current?.blur();
        Keyboard.dismiss();
        setQuickCommandsVisible(true);
    }, []);
    const handleCloseQuickCommands = React.useCallback(() => {
        setQuickCommandsVisible(false);
    }, []);

    const { inputHistory, rememberSentInput } = useInputHistory();
    const [sessionPrompt, setSessionPrompt] = React.useState(() => {
        if (tempSessionData?.prompt) return tempSessionData.prompt;
        if (tempSessionData?.contextPrompt || tempSessionData?.externalContext) return '';
        return prompt || persistedDraft?.input || '';
    });
    const [isCreating, setIsCreating] = React.useState(false);

    // Image picker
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

    // Files are only staged here; they upload to the new session's machine once it exists
    const fileAttachments = useFileAttachments(null);
    const { uploadStaged, pickFiles, addVideos } = fileAttachments;
    const [scheduleSheetVisible, setScheduleSheetVisible] = React.useState(false);

    // Restore images from persisted draft on mount
    React.useEffect(() => {
        if (persistedDraft?.images && persistedDraft.images.length > 0) {
            initImages(persistedDraft.images);
        }
    }, []);

    const fileInputRef = React.useRef<HTMLInputElement>(null);
    const [imagePickerSheetVisible, setImagePickerSheetVisible] = React.useState(false);

    const supportsImages = agentType === 'claude' || agentType === 'gemini' || agentType === 'codex' || agentType === 'qoder' || agentType === 'antigravity' || agentType === 'deepseek';
    const isFocused = useIsFocused();
    const isMountedRef = React.useRef(true);
    const isFocusedRef = React.useRef(isFocused);
    isFocusedRef.current = isFocused;
    React.useEffect(() => {
        isMountedRef.current = true;
        return () => {
            isMountedRef.current = false;
        };
    }, []);

    // What another app shared, when the share-target page sent it to a new session
    useSharedContentIntake({
        target: SHARE_TARGET_NEW,
        enabled: isFocused,
        setText: setSessionPrompt,
        addImages: addSharedImages,
        addFiles: fileAttachments.addSharedFiles,
    });

    const handleImageButtonPress = React.useCallback(() => {
        setImagePickerSheetVisible(true);
    }, []);

    // Add (+) menu, same as in a session. Image rows are disabled (not hidden) when the AI has no
    // image support. Web has no camera and opens the file picker for the library.
    const imagePickerMenuItems: ActionMenuItem[] = React.useMemo(() => [
        ...(Platform.OS === 'web' ? [] : [{ label: t('session.takePhoto'), icon: { ionicon: 'camera-outline', sfSymbol: 'camera' }, onPress: pickFromCamera, disabled: !supportsImages } satisfies ActionMenuItem]),
        {
            label: t('session.chooseFromLibrary'),
            icon: { ionicon: 'images-outline', sfSymbol: 'photo.on.rectangle' },
            onPress: Platform.OS === 'web' ? () => fileInputRef.current?.click() : () => void pickFromGallery({ onVideos: addVideos }),
            disabled: !supportsImages,
        },
        { label: t('session.files.menu'), icon: { ionicon: 'document-outline', sfSymbol: 'doc' }, onPress: () => void pickFiles() },
        { label: t('session.scheduleMessage'), icon: { ionicon: 'time-outline', sfSymbol: 'clock' }, onPress: () => setScheduleSheetVisible(true) },
    ], [pickFromCamera, pickFromGallery, addVideos, supportsImages, pickFiles]);

    // Files dropped or pasted into the composer (web): images the AI can see go as images, the
    // rest upload to the machine as files.
    const addFiles = fileAttachments.addFiles;
    const splitIncomingFiles = React.useCallback((files: File[]) => splitComposerFiles(files, {
        imageTypes: DEFAULT_ALLOWED_TYPES,
        supportsImages,
        canAttachFiles: true,
    }), [supportsImages]);
    const addIncomingFiles = React.useCallback(async (files: File[]) => {
        const split = splitIncomingFiles(files);
        if (split.files.length > 0) addFiles(split.files);
        if (split.images.length > 0) await addImagesFromFiles(split.images);
    }, [splitIncomingFiles, addFiles, addImagesFromFiles]);

    const handleFileInputChange = React.useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
        const files = event.target.files;
        if (!files || files.length === 0) return;
        void addIncomingFiles(Array.from(files));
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

    // Add paste event listener for images and files (web only)
    React.useEffect(() => {
        if (Platform.OS !== 'web') return;

        const pasteListener = (e: Event) => handlePaste(e as ClipboardEvent);
        document.addEventListener('paste', pasteListener);

        return () => {
            document.removeEventListener('paste', pasteListener);
        };
    }, [handlePaste]);

    const { dropZoneRef, isDragging: isDraggingFile } = useWebFileDrop({
        enabled: isFocused,
        onFileDrop: addIncomingFiles,
    });

    // Handle machineId route param from picker screens (main's navigation pattern)
    React.useEffect(() => {
        if (typeof machineIdParam !== 'string' || machines.length === 0) {
            return;
        }
        if (!machines.some(m => m.id === machineIdParam)) {
            return;
        }
        if (machineIdParam !== selectedMachineId) {
            hasManualMachineOrPathSelectionRef.current = true;
            tabDefaultSelectionRef.current = false;
            setSelectedMachineId(machineIdParam);
            const bestPath = getRecentPathForMachine(machineIdParam, recentMachinePaths);
            setSelectedPath(bestPath);
        }
    }, [machineIdParam, machines, recentMachinePaths, selectedMachineId]);

    // Handle path route param from picker screens (main's navigation pattern)
    React.useEffect(() => {
        if (typeof pathParam !== 'string') {
            return;
        }
        const trimmedPath = pathParam.trim();
        if (trimmedPath && trimmedPath !== selectedPath) {
            hasManualMachineOrPathSelectionRef.current = true;
            tabDefaultSelectionRef.current = false;
            setSelectedPath(trimmedPath);
        }
    }, [pathParam, selectedPath]);

    // Load registered repos from server when machine is selected (ensures repos
    // are available even if the user hasn't visited the machine detail page yet,
    // and always fetches fresh data to stay in sync with other devices/pages)
    React.useEffect(() => {
        if (!selectedMachineId) return;
        const credentials = sync.getCredentials();
        if (!credentials) return;
        loadRegisteredRepos(credentials, selectedMachineId).then(({ repos, version }) => {
            if (repos.length > 0) {
                storage.getState().setRegisteredRepos(selectedMachineId, repos, version);
            }
        }).catch(() => { /* ignore load errors */ });
    }, [selectedMachineId]);

    // Path selection state - initialize with formatted selected path

    // CLI Detection - automatic, non-blocking detection of installed CLIs on selected machine
    const cliAvailability = useCLIDetection(selectedMachineId);
    const lastCliMachineIdRef = React.useRef<string | null>(selectedMachineId);
    const isCliAvailabilityFreshForMachine =
        cliAvailability.timestamp > 0
        && !cliAvailability.isDetecting
        && lastCliMachineIdRef.current === selectedMachineId;
    React.useEffect(() => {
        lastCliMachineIdRef.current = selectedMachineId;
    }, [selectedMachineId]);

    // Project-managed defaults for the currently selected (machineId, path)
    const currentProjectKey = React.useMemo(
        () => (selectedMachineId && selectedPath.trim()
            ? normalizeProjectSettingsKey(selectedMachineId, selectedPath)
            : null),
        [selectedMachineId, selectedPath],
    );
    const currentProjectManagedSettings = React.useMemo(
        () => (selectedMachineId && selectedPath.trim()
            ? getProjectManagedSettings(projectSettings, selectedMachineId, selectedPath)
            : undefined),
        [projectSettings, selectedMachineId, selectedPath],
    );
    // The selected directory by its project's name — its custom name if it has one.
    // (`~` paths resolve against the selected machine's home directory.)
    const currentProjectName = useProjectDisplayName(selectedMachineId, selectedPath);
    const hasCurrentProjectSettings = React.useMemo(
        () => hasProjectSessionOverrides(currentProjectManagedSettings),
        [currentProjectManagedSettings],
    );

    // Initialize /new MCP draft on mount and whenever the user switches to a different (machineId, path).
    // Staying on the same project preserves any temporary toggles made in /new/settings.
    const lastMcpProjectKeyRef = React.useRef<string | null | undefined>(undefined);
    React.useEffect(() => {
        if (lastMcpProjectKeyRef.current !== currentProjectKey) {
            lastMcpProjectKeyRef.current = currentProjectKey;
            initNewSessionMcpDraft(
                resolveProjectMcpDraft({
                    globalDefaults: {
                        dootaskEnabled: lastUsedSessionMcpDooTask,
                        githubEnabled: lastUsedSessionMcpGitHub,
                        enabledCustomIds: lastUsedSessionMcpIds,
                    },
                    customMcpServers,
                    managedSettings: currentProjectManagedSettings,
                    dootaskLocked: isDooTaskTaskEntry,
                }),
            );
            return;
        }
        setNewSessionMcpDooTaskLocked(isDooTaskTaskEntry);
    }, [
        currentProjectKey,
        currentProjectManagedSettings,
        isDooTaskTaskEntry,
        lastUsedSessionMcpDooTask,
        lastUsedSessionMcpGitHub,
        lastUsedSessionMcpIds,
        customMcpServers,
    ]);

    // Apply project defaultAgent when selecting or switching (machineId, path),
    // resetting manual per-page overrides only on project switch.
    const lastAppliedProjectKeyRef = React.useRef<string | null | undefined>(undefined);
    const lastAppliedProjectAgentRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (editScheduledTaskId || reuseSessionIdParam) return;

        const projectChanged = lastAppliedProjectKeyRef.current !== currentProjectKey;
        const hadPreviousProject = lastAppliedProjectKeyRef.current !== undefined;
        if (projectChanged) {
            lastAppliedProjectKeyRef.current = currentProjectKey;
            if (hadPreviousProject) {
                hasManualAgentSelectionRef.current = false;
                manualPermissionModeByAgentRef.current = {};
                manualModelModeByAgentRef.current = {};
            }
        }

        if (hasManualAgentSelectionRef.current) return;

        const nextConfiguredAgent = currentProjectManagedSettings?.defaultAgent ?? null;
        if (!projectChanged && nextConfiguredAgent === lastAppliedProjectAgentRef.current) {
            return;
        }
        lastAppliedProjectAgentRef.current = nextConfiguredAgent;

        const fallbackAgent: AgentChoice = tempSessionData?.agentType
            ?? (isAgentChoice(lastUsedAgent) ? lastUsedAgent : 'claude');
        const resolved = resolveProjectDefaultAgent(
            currentProjectManagedSettings,
            fallbackAgent,
            {
                cliAvailability: isCliAvailabilityFreshForMachine ? cliAvailability : undefined,
                lockAgent: Boolean(tempSessionData?.agentType),
            },
        );

        if (resolved.applied) {
            appliedProjectDefaultAgentRef.current = true;
            setAgentChoice((prev) => (prev === resolved.agentChoice ? prev : resolved.agentChoice));
        } else if (projectChanged && appliedProjectDefaultAgentRef.current) {
            appliedProjectDefaultAgentRef.current = false;
            setAgentChoice((prev) => (prev === fallbackAgent ? prev : fallbackAgent));
        }
    }, [
        currentProjectKey,
        currentProjectManagedSettings,
        editScheduledTaskId,
        reuseSessionIdParam,
        tempSessionData?.agentType,
        lastUsedAgent,
        isCliAvailabilityFreshForMachine,
        cliAvailability,
    ]);

    const projectDefaultPermissionMode = React.useMemo(
        () => (editScheduledTaskId || reuseSessionIdParam
            ? undefined
            : resolveProjectDefaultPermissionMode(currentProjectManagedSettings, agentChoice)),
        [editScheduledTaskId, reuseSessionIdParam, currentProjectManagedSettings, agentChoice],
    );
    const projectDefaultModelMode = React.useMemo(
        () => (editScheduledTaskId || reuseSessionIdParam
            ? undefined
            : resolveProjectDefaultModelMode(currentProjectManagedSettings, agentChoice)),
        [editScheduledTaskId, reuseSessionIdParam, currentProjectManagedSettings, agentChoice],
    );

    // Agents offered in the input's settings overlay: every one not detected as missing on the selected
    // machine (picking one would make the auto-correct below jump back to the first available agent).
    // Note: Does NOT persist immediately - persistence is handled by useEffect above
    const availableAgents = React.useMemo(() => (
        AGENT_CHOICES.filter((choice) => choice === agentChoice || cliAvailability[choice] !== false)
    ), [cliAvailability, agentChoice]);

    // Auto-correct invalid agent selection after CLI detection completes
    // This handles the case where lastUsedAgent was 'codex' but codex is not installed
    React.useEffect(() => {
        // Only act when detection has completed (timestamp > 0)
        if (cliAvailability.timestamp === 0) return;

        // Check if currently selected agent is available
        const agentAvailable = cliAvailability[agentChoice];

        if (agentAvailable === false) {
            // Current agent not available - find first available
            // (falls back to claude, which will fail at spawn with a clear error)
            const availableAgent = AGENT_CHOICES.find((choice) => cliAvailability[choice] === true) ?? 'claude';

            console.warn(`[AgentSelection] ${agentChoice} not available, switching to ${availableAgent}`);
            setAgentChoice(availableAgent);
        }
    }, [cliAvailability, agentChoice]);

    const selectedMachine = React.useMemo(() => {
        if (!selectedMachineId) return null;
        return machines.find(m => m.id === selectedMachineId);
    }, [selectedMachineId, machines]);

    // Claude Code, Codex and Gemini CLI take any model id (one may be typed in), so a saved one is kept as is.
    // Antigravity and Qoder take only what the account lists: a saved model is kept while the machine still
    // offers it, with its effort and context window. Until the machine has listed its models this launch, the
    // saved or stand-in list can't tell, so the saved one is kept rather than flashing another.
    const { models: agentModels, complete: agentModelsComplete, loading: agentModelsLoading, refresh: refreshAgentModels } = useAgentModels(selectedMachineId, agentChoice, { refreshOnMount: true });
    const isModelModeAvailable = (mode: string) => {
        if (agentType !== 'qoder' && agentType !== 'antigravity' && agentType !== 'deepseek') return isModelModeFormat(mode);
        if (!agentModelsComplete || !agentModels) return true;
        const { model, contextWindow } = parseModelMode(mode, agentType);
        const listed = findAgentModel(agentModels, model);
        return isModelModeOffered(mode, agentModels, agentType)
            && (!contextWindow || !!listed?.contextWindows?.includes(contextWindow)
                || (!!listed?.contextWindowRange && contextWindow >= listed.contextWindowRange.min && contextWindow <= listed.contextWindowRange.max));
    };
    // Qoder offers no "CLI configured" entry, so it starts on the first model the account lists.
    const fallbackModelMode = agentType === 'qoder' ? agentModels?.[0]?.code ?? MODEL_MODE_DEFAULT : MODEL_MODE_DEFAULT;

    /** Save defaultTargetBranch on a registered repo (fire-and-forget). */
    const persistDefaultBranch = React.useCallback((mId: string, repoId: string, branch: string) => {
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

    /** Handle folder selected from FolderPickerSheet (registers + selects + branch picker). */
    const handleFolderSelected = React.useCallback(async (selectedPath: string) => {
        if (!selectedMachineId) return;
        const gitCheck = await machineBash(selectedMachineId, 'git rev-parse --git-dir', selectedPath);
        if (!gitCheck.success) {
            const stderr = gitCheck.stderr?.trim() || '';
            const isNotRepo = !stderr || stderr.includes('not a git repository');
            Modal.alert(t('common.error'), isNotRepo ? t('newSession.worktree.notGitRepo') : stderr);
            return;
        }
        const displayName = selectedPath.split('/').filter(Boolean).pop() || 'repo';

        // Register the repo permanently so it persists and shows in the picker next time
        let repoToSelect: RegisteredRepo;
        const currentRepos = storage.getState().registeredRepos[selectedMachineId] || [];
        const existing = currentRepos.find(r => r.path === selectedPath);
        if (existing) {
            repoToSelect = existing;
        } else {
            repoToSelect = { id: randomUUID(), path: selectedPath, displayName };
            const updatedRepos = [...currentRepos, repoToSelect];
            const version = storage.getState().registeredReposVersions[selectedMachineId] ?? -1;
            const credentials = sync.getCredentials();
            if (credentials) {
                try {
                    const newVersion = await saveRegisteredRepos(credentials, selectedMachineId, updatedRepos, version);
                    storage.getState().setRegisteredRepos(selectedMachineId, updatedRepos, newVersion);
                } catch {
                    storage.getState().setRegisteredRepos(selectedMachineId, updatedRepos, version);
                }
            } else {
                storage.getState().setRegisteredRepos(selectedMachineId, updatedRepos, version);
            }
        }

        // Fetch current branch, local branches, and remote branches in parallel
        const [currentBranchResult, localResult, remoteResult] = await Promise.all([
            machineBash(selectedMachineId, 'git rev-parse --abbrev-ref HEAD', selectedPath),
            machineBash(selectedMachineId, "git branch --list --format='%(refname:short)'", selectedPath),
            machineBash(selectedMachineId, "git branch -r --format='%(refname:short)'", selectedPath),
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
            if (finalBranch) persistDefaultBranch(selectedMachineId, repoToSelect.id, finalBranch);
        } else {
            setSelectedRepos(prev => [...prev, { repo: repoToSelect, targetBranch: currentBranch }]);
            if (currentBranch) persistDefaultBranch(selectedMachineId, repoToSelect.id, currentBranch);
        }
    }, [selectedMachineId, persistDefaultBranch]);

    const handleAddDirectory = React.useCallback(() => {
        folderPickerRef.current?.present();
    }, []);

    // Validation
    const canCreate = React.useMemo(() => {
        return (
            selectedMachineId !== null &&
            selectedPath.trim() !== ''
        );
    }, [selectedMachineId, selectedPath]);

    // Restore saved permission mode when agent type changes
    React.useEffect(() => {
        const validClaudeModes: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'];
        const validCodexModes: PermissionMode[] = ['default', 'read-only', 'on-failure', 'full-auto'];
        const validGeminiModes: PermissionMode[] = ['default', 'auto_edit', 'plan', 'yolo'];
        const validQoderModes: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'yolo'];
        const validAntigravityModes: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'plan', 'yolo'];
        const validDeepSeekModes: PermissionMode[] = ['default', 'read-only', 'plan', 'yolo'];
        const validModes = agentType === 'codex' ? validCodexModes : agentType === 'gemini' ? validGeminiModes : agentType === 'qoder' ? validQoderModes : agentType === 'antigravity' ? validAntigravityModes : agentType === 'deepseek' ? validDeepSeekModes : validClaudeModes;
        const manualMode = manualPermissionModeByAgentRef.current[agentChoice];

        if (manualMode && validModes.includes(manualMode)) {
            setPermissionMode((prev) => (prev === manualMode ? prev : manualMode));
            return;
        }

        if (projectDefaultPermissionMode && validModes.includes(projectDefaultPermissionMode)) {
            setPermissionMode((prev) => (prev === projectDefaultPermissionMode ? prev : projectDefaultPermissionMode));
            return;
        }

        const savedMode = lastUsedSessionMode?.permissionMode;
        if (savedMode && validModes.includes(savedMode)) {
            setPermissionMode((prev) => (prev === savedMode ? prev : savedMode));
        } else {
            setPermissionMode((prev) => (prev === 'default' ? prev : 'default'));
        }
    }, [agentType, agentChoice, projectDefaultPermissionMode, lastUsedSessionMode?.permissionMode]);

    // Restore saved model mode when agent type changes
    React.useEffect(() => {
        const manualMode = manualModelModeByAgentRef.current[agentChoice];
        if (manualMode && isModelModeAvailable(manualMode)) {
            setModelMode((prev) => (prev === manualMode ? prev : manualMode));
            return;
        }

        if (projectDefaultModelMode && isModelModeAvailable(projectDefaultModelMode)) {
            setModelMode((prev) => (prev === projectDefaultModelMode ? prev : (projectDefaultModelMode as ModelMode)));
            return;
        }

        const savedMode = lastUsedSessionMode?.modelMode;
        if (savedMode && isModelModeAvailable(savedMode)) {
            setModelMode((prev) => (prev === savedMode ? prev : (savedMode as ModelMode)));
        } else {
            setModelMode((prev) => (prev === fallbackModelMode ? prev : fallbackModelMode));
        }
    }, [agentType, agentChoice, projectDefaultModelMode, lastUsedSessionMode?.modelMode, agentModels, agentModelsComplete]);

    // Restore saved fast mode when agent type changes
    React.useEffect(() => {
        const next = lastUsedSessionMode?.fastMode ?? false;
        setFastMode((prev) => (prev === next ? prev : next));
    }, [agentChoice, lastUsedSessionMode?.fastMode]);

    // Handle machine and path selection callbacks
    React.useEffect(() => {
        let handler = (machineId: string) => {
            let machine = storage.getState().machines[machineId];
            if (machine) {
                setSelectedMachineId(machineId);
                const bestPath = getRecentPathForMachine(machineId, recentMachinePaths);
                setSelectedPath(bestPath);
            }
        };
        onMachineSelected = handler;
        return () => {
            onMachineSelected = () => { };
        };
    }, [recentMachinePaths]);

    const handleMachineClick = React.useCallback(() => {
        router.push('/new/pick/machine');
    }, [router]);

    const handlePathClick = React.useCallback(() => {
        if (selectedMachineId) {
            router.push({
                pathname: '/new/pick/path',
                params: {
                    machineId: selectedMachineId,
                    selectedPath,
                },
            });
        }
    }, [selectedMachineId, selectedPath, router]);

    const handleProjectSettingsClick = React.useMemo(() => {
        if (!selectedMachineId || !selectedPath.trim()) return undefined;
        return () => {
            router.push(buildProjectSettingsHref(selectedMachineId, selectedPath) as any);
        };
    }, [selectedMachineId, selectedPath, router]);

    // Hydrate schedule spec and DooTask context from tempSessionData (e.g. DooTask detail -> Schedule)
    const hydratedTempScheduleRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!tempSessionData) return;
        const key = dataId || 'temp';
        if (hydratedTempScheduleRef.current === key) return;
        hydratedTempScheduleRef.current = key;
        setExternalContextDismissed(false);
        if (tempSessionData.initialScheduleSpec) {
            setScheduleSpec(tempSessionData.initialScheduleSpec);
        }
        if (tempSessionData.externalContext?.source === 'dootask') {
            setLinkedDooTaskContext({
                source: 'dootask',
                sourceUrl: tempSessionData.externalContext.sourceUrl,
                resourceType: (['task', 'project', 'issue', 'pr'].includes(tempSessionData.externalContext.resourceType)
                    ? tempSessionData.externalContext.resourceType
                    : 'task') as 'task' | 'project' | 'issue' | 'pr',
                resourceId: tempSessionData.externalContext.resourceId,
                title: tempSessionData.externalContext.title || tempSessionData.sessionTitle || '',
                deepLink: tempSessionData.externalContext.deepLink,
                extra: tempSessionData.externalContext.extra,
            });
        }
    }, [dataId, tempSessionData]);

    // Hydrate composer fields when editing an existing scheduled task
    const hydratedEditTaskRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!editScheduledTaskId || hydratedEditTaskRef.current === editScheduledTaskId) return;
        const env = editingScheduledTask?.envelope;
        if (!editingScheduledTask || !env) {
            void sync.refreshScheduledTaskDetail(editScheduledTaskId).catch(() => {});
            return;
        }
        hydratedEditTaskRef.current = editScheduledTaskId;
        const targetAgentChoice = agentChoiceOf(env.agent, env.qoderBuild);
        const targetPermissionMode = (env.permissionMode || 'default') as PermissionMode;
        const targetModelMode = (env.modelMode || MODEL_MODE_DEFAULT) as ModelMode;
        hasManualMachineOrPathSelectionRef.current = true;
        tabDefaultSelectionRef.current = false;
        manualPermissionModeByAgentRef.current[targetAgentChoice] = targetPermissionMode;
        manualModelModeByAgentRef.current[targetAgentChoice] = targetModelMode;
        setComposerMode('schedule');
        setSessionPrompt(env.prompt);
        setSelectedMachineId(editingScheduledTask.machineId);
        setSelectedPath(env.directory);
        setSessionType(env.useWorktree ? 'worktree' : 'simple');
        setAgentChoice(targetAgentChoice);
        setPermissionMode(targetPermissionMode);
        setModelMode(targetModelMode);
        setScheduleSpec(editingScheduledTask.scheduleSpec);
        setScheduleTimezone(editingScheduledTask.timezone || getDeviceTimezone());
        setSchedulePolicies({
            sessionMode: editingScheduledTask.sessionMode,
            offlinePolicy: editingScheduledTask.offlinePolicy,
            overlapPolicy: editingScheduledTask.overlapPolicy,
            notifyPolicy: editingScheduledTask.notifyPolicy,
        });
        setLinkedDooTaskContext(env.externalContext?.source === 'dootask' ? env.externalContext : null);
        setDooTaskActionsDraft({
            postSummaryToChat: env.dootaskActions?.postSummaryToChat ?? true,
            createTaskOnIssue: !!env.dootaskActions?.createTaskOnIssue,
            autoPauseWhenCompleted: env.dootaskActions?.autoPauseWhenCompleted ?? true,
        });
    }, [editScheduledTaskId, editingScheduledTask]);

    // Hydrate composer fields when creating a scheduled task bound to an existing session
    const hydratedReuseSessionRef = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!reuseSessionIdParam || editScheduledTaskId || hydratedReuseSessionRef.current === reuseSessionIdParam) return;
        if (!reuseSourceSession) return;
        hydratedReuseSessionRef.current = reuseSessionIdParam;
        const targetAgentChoice = sessionAgentChoice(
            reuseSourceSession.metadata?.flavor,
            reuseSourceSession.metadata?.qoderBuild,
        );
        const { agent: targetAgent } = resolveAgentChoice(targetAgentChoice);
        const validModes = validPermissionModesForAgent(targetAgent);
        const sourcePerm = reuseSourceSession.permissionMode as PermissionMode | null | undefined;
        const targetPermissionMode = sourcePerm && validModes.includes(sourcePerm) ? sourcePerm : undefined;
        const sourceModel = reuseSourceSession.modelMode;
        const targetModelMode = sourceModel && isModelModeFormat(sourceModel) ? (sourceModel as ModelMode) : undefined;

        hasManualMachineOrPathSelectionRef.current = true;
        tabDefaultSelectionRef.current = false;
        if (targetPermissionMode) {
            manualPermissionModeByAgentRef.current[targetAgentChoice] = targetPermissionMode;
            setPermissionMode(targetPermissionMode);
        }
        if (targetModelMode) {
            manualModelModeByAgentRef.current[targetAgentChoice] = targetModelMode;
            setModelMode(targetModelMode);
        }
        setComposerMode('schedule');
        if (reuseSourceSession.metadata?.machineId) {
            setSelectedMachineId(reuseSourceSession.metadata.machineId);
        }
        if (reuseSourceSession.metadata?.path) {
            setSelectedPath(reuseSourceSession.metadata.path);
        }
        setSessionType('simple');
        setAgentChoice(targetAgentChoice);
        setSchedulePolicies((prev) => ({ ...prev, sessionMode: 'reuse' }));
        setBoundReuseSessionId(reuseSourceSession.id);
        const ext = reuseSourceSession.metadata?.externalContext;
        if (ext?.source === 'dootask') {
            setExternalContextDismissed(false);
            setLinkedDooTaskContext({
                source: 'dootask',
                sourceUrl: ext.sourceUrl,
                resourceType: (['task', 'project', 'issue', 'pr'].includes(ext.resourceType)
                    ? ext.resourceType
                    : 'task') as 'task' | 'project' | 'issue' | 'pr',
                resourceId: ext.resourceId,
                title: ext.title || '',
                deepLink: ext.deepLink,
                extra: ext.extra,
            });
        }
        setReuseHydrated(true);
    }, [reuseSessionIdParam, editScheduledTaskId, reuseSourceSession]);

    // Auto-unbind the source session if the user switches away from reuse mode or changes target machine/path/agent
    React.useEffect(() => {
        if (!reuseHydrated || !boundReuseSessionId || !reuseSourceSession) return;
        const targetMachineId = reuseSourceSession.metadata?.machineId ?? null;
        const targetPath = reuseSourceSession.metadata?.path ?? '';
        const targetAgentChoice = sessionAgentChoice(
            reuseSourceSession.metadata?.flavor,
            reuseSourceSession.metadata?.qoderBuild,
        );
        const diverged = (
            schedulePolicies.sessionMode !== 'reuse'
            || selectedMachineId !== targetMachineId
            || selectedPath !== targetPath
            || agentChoice !== targetAgentChoice
            || sessionType !== 'simple'
        );
        if (diverged) {
            setBoundReuseSessionId(null);
        }
    }, [
        reuseHydrated,
        boundReuseSessionId,
        reuseSourceSession,
        schedulePolicies.sessionMode,
        selectedMachineId,
        selectedPath,
        agentChoice,
        sessionType,
    ]);

    // Session or scheduled task creation
    const handleCreateSession = React.useCallback(async (promptSnapshot?: string, deliverAt?: number) => {
        const userPrompt = (promptSnapshot ?? sessionPrompt).trim();
        const compactBlockReason = getCompactBlockReason(userPrompt, agentType);
        if (compactBlockReason) {
            const agent = agentDisplayName(agentType, qoderBuild);
            Modal.alert(
                compactBlockReason === 'arguments-not-supported'
                    ? t('session.compactArgsUnsupportedTitle')
                    : t('session.compactUnsupportedTitle'),
                compactBlockReason === 'arguments-not-supported'
                    ? t('session.compactArgsUnsupportedMessage', { agent })
                    : t('session.compactUnsupportedMessage', { agent }),
            );
            return;
        }
        const implicitContextPrompt = activeTempData?.contextPrompt?.trim() || '';
        const combinedPrompt = implicitContextPrompt
            ? (userPrompt ? `${implicitContextPrompt}\n\n${userPrompt}` : implicitContextPrompt)
            : userPrompt;

        if (!selectedMachineId) {
            Modal.alert(t('common.error'), t('newSession.noMachineSelected'));
            return;
        }
        if (!selectedPath) {
            Modal.alert(t('common.error'), t('newSession.noPathSelected'));
            return;
        }

        if (isScheduleMode) {
            if (!combinedPrompt) {
                Modal.alert(t('common.error'), t('scheduledTasks.promptRequired'));
                return;
            }
            setIsCreating(true);
            try {
                const externalContext: ScheduledTaskExternalContext | undefined = externalContextDismissed
                    ? undefined
                    : (linkedDooTaskContext
                        ?? (activeTempData?.externalContext && activeTempData.externalContext.source !== 'dootask'
                            ? {
                                source: 'github',
                                sourceUrl: activeTempData.externalContext.sourceUrl,
                                resourceType: (['task', 'project', 'issue', 'pr'].includes(activeTempData.externalContext.resourceType)
                                    ? activeTempData.externalContext.resourceType
                                    : activeTempData.externalContext.resourceType === 'pull_request'
                                        ? 'pr'
                                        : 'issue') as 'task' | 'project' | 'issue' | 'pr',
                                resourceId: activeTempData.externalContext.resourceId,
                                title: activeTempData.externalContext.title || combinedPrompt.slice(0, 40),
                                deepLink: activeTempData.externalContext.deepLink,
                                extra: activeTempData.externalContext.extra,
                            }
                            : editingScheduledTask?.envelope?.externalContext));

                const projectIdNum = Number(externalContext?.extra?.projectId);
                const dootaskActions: ScheduledTaskDooTaskActions | undefined = externalContext?.source === 'dootask'
                    ? {
                        enableMcp: true,
                        postSummaryToChat: dooTaskActionsDraft.postSummaryToChat,
                        ...(dooTaskActionsDraft.createTaskOnIssue && Number.isFinite(projectIdNum) && projectIdNum > 0
                            ? { createTaskOnIssue: { projectId: projectIdNum } }
                            : {}),
                        autoPauseWhenCompleted: dooTaskActionsDraft.autoPauseWhenCompleted,
                    }
                    : effectiveDooTaskMcpEnabled
                        ? {
                            enableMcp: true,
                            postSummaryToChat: false,
                            autoPauseWhenCompleted: false,
                        }
                        : undefined;

                const taskTitle = (
                    userPrompt
                        ? userPrompt.split('\n')[0]
                        : (externalContext?.title || combinedPrompt.split('\n')[0])
                ).slice(0, 48);

                const isEditing = Boolean(editScheduledTaskId && editingScheduledTask);
                const input = {
                    machineId: selectedMachineId,
                    enabled: editingScheduledTask ? editingScheduledTask.enabled : true,
                    scheduleSpec,
                    timezone: scheduleTimezone,
                    overlapPolicy: schedulePolicies.overlapPolicy,
                    offlinePolicy: schedulePolicies.offlinePolicy,
                    notifyPolicy: schedulePolicies.notifyPolicy,
                    sessionMode: schedulePolicies.sessionMode,
                    ...(!isEditing && boundReuseSessionId && schedulePolicies.sessionMode === 'reuse'
                        ? { reuseSessionId: boundReuseSessionId }
                        : {}),
                    ...(editingScheduledTask?.timeoutSec !== undefined ? { timeoutSec: editingScheduledTask.timeoutSec } : {}),
                    title: taskTitle,
                    prompt: combinedPrompt,
                    directory: selectedPath,
                    useWorktree: sessionType === 'worktree',
                    agent: agentType,
                    qoderBuild,
                    modelMode: modelMode || MODEL_MODE_DEFAULT,
                    permissionMode,
                    externalContext,
                    dootaskActions,
                };
                const reuseTargetChanged = isEditing && Boolean(editingScheduledTask!.reuseSessionId) && (
                    input.sessionMode !== 'reuse'
                    || input.machineId !== editingScheduledTask!.machineId
                    || !editingScheduledTask!.envelope
                    || agentChoiceOf(input.agent, input.qoderBuild)
                        !== agentChoiceOf(editingScheduledTask!.envelope.agent, editingScheduledTask!.envelope.qoderBuild)
                    || input.directory !== editingScheduledTask!.envelope?.directory
                );
                // Releasing a still-running bound session would leave it running unbound in the
                // session list, so offer to archive it with the save.
                const releasedSession = reuseTargetChanged
                    ? getArchivableReuseSession(editingScheduledTask!, storage.getState().sessions)
                    : null;
                const unbindChoice = releasedSession
                    ? await confirmUnbindReuseSessionOnEdit()
                    : { confirmed: true, archiveSessions: false };
                if (!unbindChoice.confirmed) return;
                const saved = isEditing
                    ? await sync.updateScheduledTask(editScheduledTaskId!, {
                        fullInput: input,
                        nextPayloadVersion: (editingScheduledTask!.payloadVersion ?? 1) + 1,
                        ...(reuseTargetChanged ? { reuseSessionId: null } : {}),
                    })
                    : await sync.createScheduledTask(input);
                if (releasedSession && unbindChoice.archiveSessions) {
                    await archiveSessionFromApp(releasedSession).catch(() => {
                        showToast(t('scheduledTasks.editUnbindReuseSessionArchiveFailed'));
                    });
                }

                if (isMountedRef.current && isFocusedRef.current) {
                    if (isEditing && router.canGoBack()) {
                        router.back();
                    } else {
                        router.replace(`/scheduled-tasks/${saved.id}`);
                    }
                }
            } catch (error) {
                Modal.alert(t('common.error'), error instanceof Error ? error.message : String(error));
            } finally {
                if (isMountedRef.current) {
                    setIsCreating(false);
                }
            }
            return;
        }

        if (userPrompt) {
            rememberSentInput(userPrompt);
            rememberSentSuggestions(agentType, userPrompt);
        }

        let promptToSend = combinedPrompt;
        if (
            activeTempData?.externalContext?.source === 'dootask'
            && activeTempData.externalContext.resourceType === 'task'
            && dooTaskActionsDraft.postSummaryToChat
        ) {
            const chatInstruction = `[DooTask 联动指令]\n完成后请使用 DooTask MCP 工具将简洁的执行摘要发送到任务 #${activeTempData.externalContext.resourceId} 的讨论群中。`;
            promptToSend = promptToSend ? `${promptToSend}\n\n${chatInstruction}` : chatInstruction;
        }

        setIsCreating(true);

        try {
            let actualPath = selectedPath;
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
                    const wsResult = await createWorkspace(selectedMachineId, repoInputs);
                    if (!wsResult.success) {
                        Modal.alert(t('common.error'), t('newSession.worktree.failed', { error: wsResult.error || 'Unknown error' }));
                        setIsCreating(false);
                        return;
                    }
                    workspaceRepos = wsResult.repos;
                    workspacePath = wsResult.workspacePath;

                    // Build repoScripts from registered repo config
                    const allRegisteredRepos = storage.getState().registeredRepos[selectedMachineId] || [];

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
                    const worktreeResult = await createWorktree(selectedMachineId, selectedPath);
                    if (!worktreeResult.success) {
                        if (worktreeResult.error === 'Not a Git repository') {
                            Modal.alert(t('common.error'), t('newSession.worktree.notGitRepo'));
                        } else {
                            Modal.alert(t('common.error'), t('newSession.worktree.failed', { error: worktreeResult.error || 'Unknown error' }));
                        }
                        setIsCreating(false);
                        return;
                    }
                    actualPath = worktreeResult.worktreePath;
                    worktreeBranchName = worktreeResult.branchName;
                }
            }

            // Resolve enabled MCP servers (DooTask with dtp_ token, GitHub, and user-managed HTTP/STDIO MCPs)
            const resolvedMcpServers = await resolveSessionMcpServers({
                enableDooTask: effectiveDooTaskMcpEnabled,
                dootaskProfile,
                enableGitHub: effectiveGitHubMcpEnabled,
                githubConnected: isGitHubConnected,
                credentials: auth.credentials,
                customMcpServers,
                enabledCustomIds: mcpDraft.enabledCustomIds,
                passthroughServers: activeTempData?.mcpServers,
            });

            // Save settings (remember MCP selections; DooTask task entry and project MCP overrides never pollute global memory)
            const updatedPaths = [{ machineId: selectedMachineId, path: selectedPath }, ...recentMachinePaths.filter(rp => rp.machineId !== selectedMachineId)].slice(0, 10);
            const nextMcpMemory = computeNextMcpMemoryWithProjectOverrides({
                lockedDooTask: isDooTaskTaskEntry,
                dootaskConnected: isDootaskConnected,
                enableDooTask: mcpDraft.dootaskEnabled,
                previousDooTaskMemory: lastUsedSessionMcpDooTask,
                githubConnected: isGitHubConnected,
                enableGitHub: mcpDraft.githubEnabled,
                previousGitHubMemory: lastUsedSessionMcpGitHub,
                enabledCustomIds: mcpDraft.enabledCustomIds,
                previousCustomIds: lastUsedSessionMcpIds,
                customMcpServers,
                managedSettings: currentProjectManagedSettings,
            });
            const shouldPersistLastUsedAgent =
                hasManualAgentSelectionRef.current
                || !currentProjectManagedSettings?.defaultAgent
                || agentChoice !== currentProjectManagedSettings.defaultAgent;
            sync.applySettings({
                recentMachinePaths: updatedPaths,
                ...(shouldPersistLastUsedAgent ? { lastUsedAgent: agentChoice } : {}),
                ...nextMcpMemory,
            });

            const mergedEnvironmentVariables = mergeProjectSpawnEnvVars(
                currentProjectManagedSettings,
                activeTempData?.environmentVariables,
            );

            const result = await machineSpawnNewSession({
                machineId: selectedMachineId,
                directory: actualPath,
                approvedNewDirectoryCreation: true,
                agent: agentType,
                qoderBuild,
                ...(mergedEnvironmentVariables ? { environmentVariables: mergedEnvironmentVariables } : {}),
                // Pass worktree metadata so CLI includes it in initial metadata (avoids race condition)
                ...(sessionType === 'worktree' && worktreeBranchName ? {
                    worktreeBasePath: selectedPath,
                    worktreeBranchName,
                } : {}),
                // Pass workspace metadata for multi-repo sessions
                ...(workspaceRepos ? { workspaceRepos, workspacePath, repoScripts } : {}),
                // Pass through resolved MCP servers and session title
                ...(resolvedMcpServers.length > 0 ? { mcpServers: resolvedMcpServers } : {}),
                ...(activeTempData?.sessionTitle ? { sessionTitle: activeTempData.sessionTitle } : {}),
                // Written to metadata only after the spawn, so the DooTask prompt is passed along here
                appendSystemPrompt: buildAppendSystemPrompt(activeTempData?.externalContext),
            });

            if (result.type === 'error') {
                throw new Error(result.errorMessage);
            }
            if (result.type === 'success' && result.sessionId) {
                // Clear draft state on successful session creation
                clearNewSessionDraft();

                await sync.refreshSessions();

                // Write external context, session icon, and githubRepo to metadata
                if (activeTempData?.externalContext || activeTempData?.sessionIcon || activeTempData?.githubRepo) {
                    const freshSession = storage.getState().sessions[result.sessionId];
                    if (freshSession?.metadata) {
                        try {
                            await sessionUpdateMetadataFields(
                                result.sessionId,
                                freshSession.metadata,
                                {
                                    ...(activeTempData.externalContext ? { externalContext: activeTempData.externalContext } : {}),
                                    ...(activeTempData.sessionIcon ? { sessionIcon: activeTempData.sessionIcon } : {}),
                                    ...(activeTempData.githubRepo ? { githubRepo: activeTempData.githubRepo } : {}),
                                },
                                freshSession.metadataVersion
                            );
                        } catch (e) {
                            console.warn('Failed to write external context to session metadata:', e);
                        }
                    } else {
                        console.warn('Session metadata not available after refresh, external context not written for session:', result.sessionId);
                    }
                }

                // Set permission mode and model mode on the session
                storage.getState().updateSessionPermissionMode(result.sessionId, permissionMode);
                if (modelMode && modelMode !== MODEL_MODE_DEFAULT) {
                    storage.getState().updateSessionModelMode(result.sessionId, modelMode);
                }
                const hasActiveProjectModeOverride =
                    (Boolean(projectDefaultPermissionMode) && !manualPermissionModeByAgentRef.current[agentChoice])
                    || (Boolean(projectDefaultModelMode) && !manualModelModeByAgentRef.current[agentChoice]);
                sync.queueSessionModeConfigUpdate({
                    sessionId: result.sessionId,
                    agentType: agentChoice,
                    permissionMode,
                    modelMode: modelMode || MODEL_MODE_DEFAULT,
                    fastMode,
                    includeSessionEntry: true,
                    includeLastUsed: !hasActiveProjectModeOverride,
                });

                // Send initial message if provided. Use sendOrQueueMessage (the /send
                // path) so the first message gets the same hedged-retry resilience and
                // the optimistic "processing…" status as a normal send.
                let attachments: MessageAttachment[] = [];
                if (fileAttachments.files.length > 0) {
                    const uploaded = await uploadStaged(result.sessionId);
                    attachments = uploaded.attachments;
                    if (uploaded.failedNames.length > 0) {
                        Modal.alert(t('common.error'), t('session.files.notSent', { names: uploaded.failedNames.join(', ') }));
                    }
                }
                const readyImages = images.length > 0 ? await waitForImages() : [];
                if (promptToSend || readyImages.length > 0 || attachments.length > 0) {
                    await sync.sendOrQueueMessage(
                        result.sessionId, promptToSend, undefined, readyImages.length > 0 ? readyImages : undefined,
                        undefined, undefined, deliverAt, attachments.length > 0 ? attachments : undefined,
                    );
                    clearImages();
                    fileAttachments.clearFiles();
                }

                if (isMountedRef.current && isFocusedRef.current) {
                    router.replace(`/session/${result.sessionId}`, {
                        dangerouslySingular() {
                            return 'session'
                        },
                    });
                } else {
                    showToast(t('newSession.sessionStarted'));
                }
            } else {
                throw new Error('Session spawning failed - no session ID returned.');
            }
        } catch (error) {
            console.error('Failed to start session', error);
            let errorMessage = 'Failed to start session. Make sure the daemon is running on the target machine.';
            if (error instanceof Error) {
                errorMessage = error.message || errorMessage;
            }
            Modal.alert(t('common.error'), errorMessage);
            if (isMountedRef.current) {
                setIsCreating(false);
            }
        }
    }, [selectedMachineId, selectedPath, sessionPrompt, sessionType, agentType, agentChoice, qoderBuild, permissionMode, modelMode, fastMode, recentMachinePaths, router, images, clearImages, waitForImages, fileAttachments.files.length, fileAttachments.clearFiles, uploadStaged, activeTempData, externalContextDismissed, selectedRepos, isScheduleMode, scheduleSpec, scheduleTimezone, schedulePolicies, editScheduledTaskId, editingScheduledTask, boundReuseSessionId, linkedDooTaskContext, dooTaskActionsDraft, currentProjectManagedSettings, projectDefaultPermissionMode, projectDefaultModelMode, isDooTaskTaskEntry, isDootaskConnected, isGitHubConnected, dootaskProfile, auth.credentials, effectiveDooTaskMcpEnabled, effectiveGitHubMcpEnabled, mcpDraft.dootaskEnabled, mcpDraft.githubEnabled, mcpDraft.enabledCustomIds, lastUsedSessionMcpDooTask, lastUsedSessionMcpGitHub, lastUsedSessionMcpIds, customMcpServers]);

    const canAutoSubmitQuickCommand = !isScheduleMode && canCreate && !isCreating;

    const handleTriggerQuickCommand = React.useCallback((cmd: QuickCommand) => {
        if (cmd.autoSubmit && canAutoSubmitQuickCommand) {
            void handleCreateSession(cmd.content);
            return;
        }
        setSessionPrompt((prev) => (prev.trim() ? `${prev}\n${cmd.content}` : cmd.content));
        if (Platform.OS === 'web') {
            inputRef.current?.focus();
        }
    }, [canAutoSubmitQuickCommand, handleCreateSession]);

    const handleAutocompleteSuggestionSelect = React.useCallback((suggestion: ActiveSuggestionItem) => {
        if (canAutoSubmitQuickCommand && suggestion.kind === 'quick-command' && suggestion.quickCommand?.autoSubmit) {
            setSessionPrompt('');
            void handleCreateSession(suggestion.quickCommand.content);
        }
    }, [canAutoSubmitQuickCommand, handleCreateSession]);

    const screenWidth = useWindowDimensions().width;

    // Machine online status for AgentInput (DRY - reused in info box too)
    const connectionStatus = React.useMemo(() => {
        if (!selectedMachine) return undefined;
        const isOnline = isMachineOnline(selectedMachine);

        return {
            text: isOnline ? 'online' : 'offline',
            color: isOnline ? theme.colors.success : theme.colors.textDestructive,
            dotColor: isOnline ? theme.colors.success : theme.colors.textDestructive,
            isPulsing: isOnline,
        };
    }, [selectedMachine, theme]);

    // Persist the current wizard state so it survives remounts and screen navigation
    // Uses debouncing to avoid excessive writes
    // Skip draft saving when opened via external context (e.g. DooTask "Start AI Session")
    // or when creating/editing a scheduled task.
    const draftSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(() => {
        if (tempSessionData || isScheduleMode || editScheduledTaskId) return;
        if (draftSaveTimerRef.current) {
            clearTimeout(draftSaveTimerRef.current);
        }
        draftSaveTimerRef.current = setTimeout(() => {
            const shouldKeepTabDefaultOutOfDraft = tabDefaultSelectionRef.current && !hasManualMachineOrPathSelectionRef.current;
            const persistableImages = images
                .filter((img) => Boolean(img.uri))
                .map(({ uri, width, height, mimeType }) => ({ uri, width, height, mimeType }));
            saveNewSessionDraft({
                input: sessionPrompt,
                selectedMachineId: shouldKeepTabDefaultOutOfDraft ? (persistedDraft?.selectedMachineId ?? null) : selectedMachineId,
                selectedPath: shouldKeepTabDefaultOutOfDraft ? (persistedDraft?.selectedPath ?? null) : selectedPath,
                agentType,
                permissionMode,
                sessionType,
                images: persistableImages.length > 0 ? persistableImages : undefined,
                updatedAt: Date.now(),
            });
        }, 250);
        return () => {
            if (draftSaveTimerRef.current) {
                clearTimeout(draftSaveTimerRef.current);
            }
        };
    }, [tempSessionData, isScheduleMode, editScheduledTaskId, sessionPrompt, selectedMachineId, selectedPath, agentType, permissionMode, sessionType, images]);

    // Unified external context card for DooTask & GitHub across both instant session and scheduled task modes.
    const activeExternalContext = externalContextDismissed
        ? null
        : (linkedDooTaskContext
            ?? activeTempData?.externalContext
            ?? (isScheduleMode ? editingScheduledTask?.envelope?.externalContext ?? null : null));

    const hasImplicitContextPrompt = Boolean(activeTempData?.contextPrompt?.trim());

    const boundReuseSessionCard = isScheduleMode && !editScheduledTaskId && boundReuseSessionId && reuseSourceSession ? (
        <View style={{
            backgroundColor: theme.colors.surfacePressed,
            borderRadius: 16,
            paddingHorizontal: 14,
            paddingVertical: 12,
            marginBottom: 12,
        }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                <Ionicons name="link-outline" size={22} color={theme.colors.textLink} />
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ ...Typography.default(), fontSize: 12, color: theme.colors.textSecondary }} numberOfLines={1}>
                        {t('scheduledTasks.reuseSessionBound')}
                    </Text>
                    <Text style={{ ...Typography.default('semiBold'), fontSize: 13.5, color: theme.colors.text }} numberOfLines={1}>
                        {getSessionName(reuseSourceSession)}
                    </Text>
                    <Text style={{ ...Typography.default(), fontSize: 11.5, color: theme.colors.textSecondary, marginTop: 2 }} numberOfLines={1}>
                        {t('scheduledTasks.reuseSessionHint')}
                    </Text>
                </View>
                <Pressable
                    onPress={() => setBoundReuseSessionId(null)}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.remove')}
                >
                    <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            </View>
        </View>
    ) : null;

    const externalContextCard = activeExternalContext ? (
        <View style={{
            backgroundColor: theme.colors.surfacePressed,
            borderRadius: 16,
            paddingHorizontal: 14,
            paddingVertical: 12,
            marginBottom: 12,
        }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                {(() => {
                    const iconName = activeExternalContext.source === 'dootask'
                        ? 'dootask'
                        : activeExternalContext.source === 'github'
                            ? 'github'
                            : activeTempData?.sessionIcon;
                    if (!iconName) return null;
                    const resolved = resolveSessionIcon(iconName);
                    return resolved.type === 'image' ? (
                        <Image
                            source={resolved.source}
                            style={{ width: 26, height: 26, borderRadius: 6 }}
                            contentFit="cover"
                        />
                    ) : (
                        <Text style={{ fontSize: 18 }}>{resolved.value}</Text>
                    );
                })()}
                <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ ...Typography.default(), fontSize: 12, color: theme.colors.textSecondary }} numberOfLines={1}>
                        {activeExternalContext.source === 'dootask'
                            ? `${t('dootask.title')} · #${activeExternalContext.resourceId}`
                            : activeExternalContext.source === 'github'
                                ? `${t('tabs.github')} · ${activeExternalContext.resourceId}`
                                : activeExternalContext.source}
                    </Text>
                    {activeExternalContext.title ? (
                        <Text style={{ ...Typography.default('semiBold'), fontSize: 13.5, color: theme.colors.text }} numberOfLines={1}>
                            {activeExternalContext.title}
                        </Text>
                    ) : null}
                </View>
                {activeExternalContext.source === 'dootask' && (
                    <Pressable
                        onPress={() => setShowDooTaskActions((v) => !v)}
                        style={{
                            backgroundColor: theme.colors.surface,
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 8,
                        }}
                    >
                        <Text style={{ ...Typography.default('semiBold'), fontSize: 12, color: theme.colors.text }}>
                            {dooTaskActionsDraft.postSummaryToChat
                                ? t('scheduledTasks.dootaskPostChatShort')
                                : t('scheduledTasks.dootaskLinkedShort')} ▾
                        </Text>
                    </Pressable>
                )}
                <Pressable
                    onPress={() => {
                        setExternalContextDismissed(true);
                        setLinkedDooTaskContext(null);
                        setShowDooTaskActions(false);
                    }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.remove')}
                >
                    <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            </View>
            {activeExternalContext.source === 'dootask' && showDooTaskActions && (
                <View style={{
                    marginTop: 12,
                    gap: 12,
                }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 36, gap: 12 }}>
                        <Text style={{ ...Typography.default(), fontSize: 13.5, color: theme.colors.textSecondary, flex: 1 }}>
                            {t('scheduledTasks.dootaskPostSummary')}
                        </Text>
                        <Switch
                            value={dooTaskActionsDraft.postSummaryToChat}
                            onValueChange={(val) => setDooTaskActionsDraft((prev) => ({ ...prev, postSummaryToChat: val }))}
                        />
                    </View>
                    {isScheduleMode && (
                        <>
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 36, gap: 12 }}>
                                <Text style={{ ...Typography.default(), fontSize: 13.5, color: theme.colors.textSecondary, flex: 1 }}>
                                    {t('scheduledTasks.dootaskCreateOnIssue')}
                                </Text>
                                <Switch
                                    value={dooTaskActionsDraft.createTaskOnIssue}
                                    onValueChange={(val) => setDooTaskActionsDraft((prev) => ({ ...prev, createTaskOnIssue: val }))}
                                />
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 36, gap: 12 }}>
                                <Text style={{ ...Typography.default(), fontSize: 13.5, color: theme.colors.textSecondary, flex: 1 }}>
                                    {t('scheduledTasks.dootaskAutoPause')}
                                </Text>
                                <Switch
                                    value={dooTaskActionsDraft.autoPauseWhenCompleted}
                                    onValueChange={(val) => setDooTaskActionsDraft((prev) => ({ ...prev, autoPauseWhenCompleted: val }))}
                                />
                            </View>
                        </>
                    )}
                </View>
            )}
        </View>
    ) : null;

    const fileDropOverlay = isDraggingFile ? (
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
    ) : null;

    const showRepoPicker = sessionType === 'worktree' && !!selectedMachineId;
    const isWorktreeAutoPath = sessionType === 'worktree' && selectedRepos.length > 0;
    // Stable, so a re-render of this page doesn't re-render the input and its settings overlay.
    const agentInputContextHeader = React.useMemo(() => (
        <SessionTypeSelector
            embedded
            value={sessionType}
            onChange={setSessionType}
        />
    ), [sessionType]);
    const agentInputContextFooter = React.useMemo(() => showRepoPicker ? (
        // Inset like the machine and path rows above, so the chips start under their icons.
        <View style={{ paddingTop: 4, paddingHorizontal: 10 }}>
            <RepoPickerBar
                embedded
                machineId={selectedMachineId}
                selectedRepos={selectedRepos}
                onReposChange={setSelectedRepos}
                onAddDirectory={handleAddDirectory}
            />
        </View>
    ) : null, [showRepoPicker, selectedMachineId, selectedRepos, handleAddDirectory]);
    const handleImagesChange = React.useCallback((newImages: typeof images) => {
        const remainingKeys = new Set(newImages.map((img) => img.id ?? img.uri));
        for (let index = images.length - 1; index >= 0; index--) {
            const img = images[index]!;
            if (!remainingKeys.has(img.id ?? img.uri)) {
                removeImage(index);
            }
        }
    }, [images, removeImage]);
    return (
        <View ref={dropZoneRef} style={[styles.container, { position: 'relative' }, Platform.OS !== 'web' && { paddingTop: 40 + softHeaderInset }]}>
            <Stack.Screen
                options={{
                    headerTitle: editScheduledTaskId
                        ? t('scheduledTasks.editTask')
                        : isScheduleMode
                            ? t('scheduledTasks.newTask')
                            : t('newSession.title'),
                    headerRight: editScheduledTaskId ? undefined : () => (
                        <View style={{ flexDirection: 'row', alignItems: 'center', marginRight: Platform.OS === 'web' ? 8 : 0 }}>
                            <Pressable
                                onPress={() => setComposerMode((prev) => (prev === 'schedule' ? 'session' : 'schedule'))}
                                hitSlop={10}
                                accessibilityRole="button"
                                accessibilityLabel={isScheduleMode ? t('scheduledTasks.modeInstantSession') : t('scheduledTasks.newTask')}
                                style={{
                                    width: 38,
                                    height: 38,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    marginRight: HEADER_LEADING_ACTION_MARGIN,
                                }}
                            >
                                <Ionicons
                                    name={isScheduleMode ? 'alarm' : 'alarm-outline'}
                                    size={25}
                                    color={isScheduleMode ? theme.colors.textLink : theme.colors.header.tint}
                                />
                            </Pressable>
                            <Pressable
                                onPress={() => router.push('/new/settings')}
                                hitSlop={10}
                                accessibilityRole="button"
                                accessibilityLabel={t('sessionMcp.title')}
                                style={{
                                    width: 38,
                                    height: 38,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    position: 'relative',
                                }}
                            >
                                <McpIcon
                                    size={22}
                                    color={theme.colors.header.tint}
                                />
                                {enabledMcpCount > 0 && (
                                    <View
                                        pointerEvents="none"
                                        style={{
                                            position: 'absolute',
                                            top: 3,
                                            right: 2,
                                            minWidth: 15,
                                            height: 15,
                                            paddingHorizontal: 3.5,
                                            borderRadius: 7.5,
                                            backgroundColor: theme.colors.textLink,
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                        }}
                                    >
                                        <Text
                                            style={{
                                                color: '#FFFFFF',
                                                fontSize: 10,
                                                lineHeight: 11,
                                                ...Typography.default('semiBold'),
                                            }}
                                        >
                                            {enabledMcpCount > 9 ? '9+' : String(enabledMcpCount)}
                                        </Text>
                                    </View>
                                )}
                            </Pressable>
                        </View>
                    ),
                }}
            />
            {fileDropOverlay}
            <View style={{ flex: 1, justifyContent: 'flex-end' }}>
                <Animated.View style={animatedInputStyle}>
                {/* Schedule rule bar & unified external context card (DooTask / GitHub) */}
                {(isScheduleMode || externalContextCard) && (
                    <View style={{ paddingHorizontal: screenWidth > 700 ? 16 : 8 }}>
                        <View style={{ maxWidth: layout.maxWidth, width: '100%', paddingHorizontal: 8, alignSelf: 'center' }}>
                            {isScheduleMode && (
                                <ScheduleRuleBar
                                    spec={scheduleSpec}
                                    timezone={scheduleTimezone}
                                    policies={schedulePolicies}
                                    onSpecChange={handleScheduleSpecChange}
                                    onPoliciesChange={setSchedulePolicies}
                                />
                            )}
                            {boundReuseSessionCard}
                            {externalContextCard}
                            {isScheduleMode && permissionMode === 'default' && (
                                <Text style={{
                                    fontSize: 11.5,
                                    color: theme.colors.box.warning.text,
                                    marginBottom: 8,
                                    paddingHorizontal: 4,
                                    ...Typography.default(),
                                }}>
                                    {t('scheduledTasks.defaultPermissionHint')}
                                </Text>
                            )}
                        </View>
                    </View>
                )}

                {/* AgentInput with inline chips - sticky at bottom */}
                <View style={{ paddingBottom: safeArea.bottom + (Platform.OS === 'web' ? 8 : 0) }}>
                    <AgentInput
                        ref={inputRef}
                        panelSideMargin
                        rememberedModelMode={lastUsedSessionMode?.lastModelMode}
                        contextHeader={agentInputContextHeader}
                        contextFooter={agentInputContextFooter}
                        value={sessionPrompt}
                        onChangeText={setSessionPrompt}
                        inputHistory={inputHistory}
                        onSend={handleCreateSession}
                        isSendDisabled={!canCreate || (isScheduleMode && !sessionPrompt.trim() && !hasImplicitContextPrompt)}
                        allowEmptySend={!isScheduleMode || hasImplicitContextPrompt}
                        isSending={isCreating}
                        placeholder={isScheduleMode ? t('scheduledTasks.promptPlaceholder') : t('session.initialMessage')}
                        autocompletePrefixes={autocomplete.prefixes}
                        autocompleteSuggestions={autocomplete.suggestions}
                        onSuggestionSelect={handleAutocompleteSuggestionSelect}
                        onQuickCommandsPress={handleOpenQuickCommands}
                        disableQuickCommandAutoSubmit={!canAutoSubmitQuickCommand}
                        agentType={agentType}
                        qoderBuild={qoderBuild}
                        agentModels={agentModels}
                        agentModelsLoading={agentModelsLoading}
                        onRefreshModels={refreshAgentModels}
                        availableAgents={availableAgents}
                        onAgentChange={handleAgentChange}
                        permissionMode={permissionMode}
                        onPermissionModeChange={handlePermissionModeChange}
                        modelMode={modelMode}
                        onModelModeChange={handleModelModeChange}
                        fastMode={fastMode}
                        onFastModeChange={handleFastModeChange}
                        connectionStatus={connectionStatus}
                        machineName={selectedMachine?.metadata?.displayName || selectedMachine?.metadata?.host}
                        onMachineClick={handleMachineClick}
                        // The path belongs to the machine row, so it waits for the machines to load rather than showing alone.
                        currentPath={!selectedMachine ? undefined : isWorktreeAutoPath ? t('machine.worktreeAutoPath') : currentProjectName}
                        onPathClick={isWorktreeAutoPath ? undefined : handlePathClick}
                        onProjectSettingsClick={isWorktreeAutoPath ? undefined : handleProjectSettingsClick}
                        hasProjectSettings={isWorktreeAutoPath ? false : hasCurrentProjectSettings}
                        images={images}
                        onImagesChange={handleImagesChange}
                        onImageButtonPress={handleImageButtonPress}
                        imageMenuItems={imagePickerMenuItems}
                        supportsImages={supportsImages}
                        files={fileAttachments.files}
                        onRemoveFile={fileAttachments.removeFile}
                        onRetryFile={fileAttachments.retryFile}
                    />
                </View>
                </Animated.View>
            </View>

            {/* Hidden file input for web image upload */}
            {Platform.OS === 'web' && (
                <input
                    ref={fileInputRef as any}
                    type="file"
                    accept="image/jpeg,image/png,image/gif,image/webp,video/*"
                    multiple
                    style={{ display: 'none' }}
                    onChange={handleFileInputChange as any}
                />
            )}

            {/* Image Picker Sheet (native) */}
            <ActionMenuModal
                visible={imagePickerSheetVisible}
                items={imagePickerMenuItems}
                onClose={() => setImagePickerSheetVisible(false)}
                deferItemPress
            />

            <ScheduleMessageSheet
                visible={scheduleSheetVisible}
                mode="create"
                initialText={sessionPrompt}
                imageCount={images.length}
                fileCount={fileAttachments.files.length}
                autoFocus={Platform.OS === 'web'}
                onClose={() => setScheduleSheetVisible(false)}
                onSubmit={async (text, deliverAt) => {
                    await handleCreateSession(text, deliverAt);
                    setScheduleSheetVisible(false);
                }}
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

            {/* Folder picker for Add Directory flow */}
            {selectedMachineId && (
                <FolderPickerSheet
                    ref={folderPickerRef}
                    machineId={selectedMachineId}
                    homeDir={selectedMachine?.metadata?.homeDir}
                    onSelect={handleFolderSelected}
                />
            )}

            <QuickCommandsSheet
                visible={quickCommandsVisible}
                mode="agent-prompt"
                repoKey={newSessionRepoKey}
                repoKeys={newSessionRepoKeys}
                onTrigger={handleTriggerQuickCommand}
                onClose={handleCloseQuickCommands}
            />
        </View>
    );
}

export default React.memo(NewSessionWizard);
