import React from 'react';
import { View, ActivityIndicator, NativeScrollEvent, NativeSyntheticEvent, Pressable } from 'react-native';
import { Image } from 'expo-image';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Text } from '@/components/StyledText';
import { useAllMachines } from '@/sync/storage';
import { isMachineOnline } from '@/utils/machineUtils';
import { Typography } from '@/constants/Typography';
import {
    machineListClaudeSessions,
    machineSpawnNewSession,
    machineGetClaudeSessionPreview,
    machineForkClaudeSession,
    machineListGeminiSessions,
    machineGetGeminiSessionPreview,
    machineForkGeminiSession,
    machineListCodexSessions,
    machineGetCodexSessionPreview,
    machineForkCodexSession,
    machineListAntigravitySessions,
    machineGetAntigravitySessionPreview,
    machineForkAntigravitySession,
    machineListDeepSeekSessions,
    machineGetDeepSeekSessionPreview,
    machineForkDeepSeekSession,
    machineListQoderSessions,
    machineGetQoderSessionPreview,
    machineForkQoderSession,
    AgentSessionIndexEntry,
    ClaudeSessionPreviewMessage,
} from '@/sync/ops';
import { SessionPreviewSheet } from '@/components/SessionPreviewSheet';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { Modal } from '@/modal';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { sync } from '@/sync/sync';
import { formatPathRelativeToHome, formatSessionTime } from '@/utils/sessionUtils';
import { MMKV } from 'react-native-mmkv';
import { safeMmkvSet } from '@/sync/safeMmkv';
import { NativeMenu } from '@/components/NativeMenu';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { SearchField } from '@/components/SearchField';
import { agentChoiceOf, isAgentChoice, resolveAgentChoice, type AgentChoice, type AgentType } from '@/utils/agentChoice';

const mmkv = new MMKV();
const SELECTED_MACHINE_KEY = 'agent-history-selected-machine';
const SELECTED_TAB_KEY = 'agent-history-selected-tab';

// Qoder and Qoder CN keep their conversations apart, so each has a tab
const AGENT_TABS: { key: AgentChoice; label: () => string }[] = [
    { key: 'claude', label: () => t('agentHistory.tabClaude') },
    { key: 'codex', label: () => t('agentHistory.tabCodex') },
    { key: 'gemini', label: () => t('agentHistory.tabGemini') },
    { key: 'antigravity', label: () => t('agentInput.agent.antigravity') },
    { key: 'deepseek', label: () => t('agentInput.agent.deepseek') },
    { key: 'qoder', label: () => t('agentHistory.tabQoder') },
    { key: 'qodercn', label: () => t('agentHistory.tabQoderCn') },
];

const agentIcons: Record<AgentType, any> = {
    claude: require('@/assets/images/icon-claude.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    antigravity: require('@/assets/images/icon-antigravity.png'),
    deepseek: require('@/assets/images/icon-deepseek.png'),
    qoder: require('@/assets/images/icon-qoder.png'),
};

const rightIconStyle = {
    width: 29,
    height: 29,
    alignItems: 'center',
    justifyContent: 'center',
} as const;

const filterStyles = StyleSheet.create((theme) => ({
    searchContainer: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 4,
    },
    filterRow: {
        flexDirection: 'row',
        paddingHorizontal: 16,
        paddingTop: 6,
        paddingBottom: 4,
        gap: 8,
    },
    filterTrigger: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: theme.colors.surface,
        borderRadius: 10,
        paddingHorizontal: 10,
        height: 36,
    },
    filterTriggerText: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
}));

type HistoryGroup = {
    key: string;
    label: string;
    entries: AgentSessionIndexEntry[];
};

function formatDateHeader(date: Date): string {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const sessionDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

    if (sessionDate.getTime() === today.getTime()) {
        return t('sessionHistory.today');
    } else if (sessionDate.getTime() === yesterday.getTime()) {
        return t('sessionHistory.yesterday');
    } else {
        const diffTime = today.getTime() - sessionDate.getTime();
        const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
        return t('sessionHistory.daysAgo', { count: diffDays });
    }
}

function groupSessionsByDate(sessions: AgentSessionIndexEntry[]): HistoryGroup[] {
    const sorted = sessions
        .slice()
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    const groups: HistoryGroup[] = [];
    let currentKey: string | null = null;
    let currentEntries: AgentSessionIndexEntry[] = [];

    const flush = () => {
        if (!currentEntries.length || !currentKey) return;
        const label = currentKey === 'unknown'
            ? t('message.unknownTime')
            : formatDateHeader(new Date(currentKey));
        groups.push({ key: currentKey, label, entries: currentEntries });
    };

    for (const entry of sorted) {
        const dateKey = entry.updatedAt ? new Date(entry.updatedAt).toDateString() : 'unknown';
        if (currentKey !== dateKey) {
            flush();
            currentKey = dateKey;
            currentEntries = [entry];
        } else {
            currentEntries.push(entry);
        }
    }

    flush();
    return groups;
}

function getSessionTitle(entry: AgentSessionIndexEntry): string {
    const title = entry.title?.trim();
    if (title) return title;
    if (entry.originalPath) {
        const parts = entry.originalPath.split(/[\\/]/).filter(Boolean);
        if (parts.length > 0) {
            return parts[parts.length - 1];
        }
        return entry.originalPath;
    }
    return t('machine.untitledSession');
}

// Memoized: the menus opening and closing, and every machine heartbeat, re-render the page, and
// with a long history re-rendering all of its rows each time held up the menus.
const HistorySessionList = React.memo(function HistorySessionList({ groups, homeDir, resumingSessionId, onOpenPreview, onResume }: {
    groups: HistoryGroup[];
    homeDir: string | undefined;
    resumingSessionId: string | null;
    onOpenPreview: (entry: AgentSessionIndexEntry) => void;
    onResume: (entry: AgentSessionIndexEntry) => void;
}) {
    const { theme } = useUnistyles();
    return (
        <>
            {groups.map((group) => (
                <ItemGroup key={`date-${group.key}`} title={group.label}>
                    {group.entries.map((entry, entryIndex) => {
                        const time = formatSessionTime(entry.updatedAt);
                        const displayPath = entry.originalPath
                            ? formatPathRelativeToHome(entry.originalPath, homeDir)
                            : t('claudeHistory.pathUnavailable');
                        const shortHash = entry.sessionId.substring(0, 6);
                        const msgCount = entry.messageCount ? `${entry.messageCount} messages` : null;
                        const line2Parts = [time, msgCount, shortHash, entry.gitBranch].filter(Boolean);
                        const line2 = line2Parts.join(' \u2022 ');
                        const subtitle = line2 ? `${displayPath}\n${line2}` : displayPath;
                        const title = getSessionTitle(entry);

                        const isResuming = resumingSessionId === entry.sessionId;
                        return (
                            <Item
                                key={`${entry.agent}-${entry.sessionId}-${entryIndex}`}
                                title={title}
                                subtitle={subtitle}
                                subtitleLines={2}
                                disabled={!entry.originalPath || resumingSessionId !== null}
                                showChevron={false}
                                titleStyle={{
                                    fontSize: 15,
                                    fontWeight: '500',
                                }}
                                subtitleStyle={{
                                    fontSize: 13,
                                    lineHeight: 16,
                                }}
                                iconContainerStyle={{
                                    width: 48,
                                    height: 48,
                                    marginRight: 16
                                }}
                                icon={(
                                    <Image
                                        source={agentIcons[entry.agent]}
                                        style={[
                                            { width: 48, height: 48 },
                                            (entry.agent === 'codex' || entry.agent === 'antigravity') && { transform: [{ scale: 0.92 }] }
                                        ]}
                                        contentFit="contain"
                                        tintColor={entry.agent === 'codex' || entry.agent === 'qoder' ? theme.colors.text : undefined}
                                    />
                                )}
                                rightElement={!isResuming ? (
                                    <Pressable
                                        style={rightIconStyle}
                                        onPress={(event) => {
                                            event.stopPropagation?.();
                                            onResume(entry);
                                        }}
                                    >
                                        <Ionicons
                                            name="play-circle-outline"
                                            size={29}
                                            color={theme.colors.groupped.chevron}
                                        />
                                    </Pressable>
                                ) : (
                                    <View style={rightIconStyle}>
                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    </View>
                                )}
                                onPress={() => onOpenPreview(entry)}
                            />
                        );
                    })}
                </ItemGroup>
            ))}
        </>
    );
});

export default function AgentHistoryPage() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const params = useLocalSearchParams<{ search?: string | string[]; machineId?: string | string[]; agent?: string | string[] }>();
    const initialSearchParam = Array.isArray(params.search) ? params.search[0] : params.search;
    const initialMachineParam = Array.isArray(params.machineId) ? params.machineId[0] : params.machineId;
    const initialAgentParam = Array.isArray(params.agent) ? params.agent[0] : params.agent;
    const machines = useAllMachines();
    const pageSize = 50;
    const loadMoreInFlightRef = React.useRef(false);
    const lastRequestedOffsetRef = React.useRef<number | null>(null);

    const resolveSupportedHistoryTab = React.useCallback((candidate: string | undefined): AgentChoice | null => {
        if (!candidate || !isAgentChoice(candidate)) return null;
        return AGENT_TABS.some((tab) => tab.key === candidate) ? candidate : null;
    }, []);

    const [activeTab, setActiveTab] = React.useState<AgentChoice>(() => {
        const fromParam = resolveSupportedHistoryTab(initialAgentParam);
        if (fromParam) return fromParam;
        const saved = mmkv.getString(SELECTED_TAB_KEY);
        return isAgentChoice(saved) && AGENT_TABS.some((tab) => tab.key === saved) ? saved : 'claude';
    });
    const { agent: activeAgent, qoderBuild: activeQoderBuild } = resolveAgentChoice(activeTab);
    const [selectedMachineId, setSelectedMachineId] = React.useState<string | null>(() => initialMachineParam ?? null);
    const [sessions, setSessions] = React.useState<AgentSessionIndexEntry[] | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [loadingMore, setLoadingMore] = React.useState(false);
    const [totalCount, setTotalCount] = React.useState<number | null>(null);
    const [resumingSessionId, setResumingSessionId] = React.useState<string | null>(null);
    const [searchQuery, setSearchQuery] = React.useState(() => initialSearchParam ?? '');
    const [searchTrigger, setSearchTrigger] = React.useState(0);
    const searchDebounceRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const [machineMenuVisible, setMachineMenuVisible] = React.useState(false);
    const [agentMenuVisible, setAgentMenuVisible] = React.useState(false);

    // Apply incoming route filters (e.g. from `/resume [search]` or `/sessions [search]`)
    React.useEffect(() => {
        const nextTab = resolveSupportedHistoryTab(initialAgentParam);
        if (nextTab) {
            setActiveTab(nextTab);
        }
        if (initialMachineParam) {
            setSelectedMachineId(initialMachineParam);
        }
        if (initialSearchParam !== undefined) {
            setSearchQuery(initialSearchParam);
            setSearchTrigger((prev) => prev + 1);
        }
    }, [initialAgentParam, initialMachineParam, initialSearchParam, resolveSupportedHistoryTab]);

    // Preview sheet state
    const [previewEntry, setPreviewEntry] = React.useState<AgentSessionIndexEntry | null>(null);
    const [previewMessages, setPreviewMessages] = React.useState<ClaudeSessionPreviewMessage[] | null>(null);
    const [previewLoading, setPreviewLoading] = React.useState(false);
    const lastPreviewSessionIdRef = React.useRef<string | null>(null);

    const selectedMachine = React.useMemo(
        () => machines.find((machine) => machine.id === selectedMachineId) || null,
        [machines, selectedMachineId]
    );
    const groupedSessions = React.useMemo(() => {
        if (!sessions) return [];
        return groupSessionsByDate(sessions);
    }, [sessions]);
    const hasMore = React.useMemo(() => {
        if (totalCount == null || !sessions) return false;
        return sessions.length < totalCount;
    }, [sessions, totalCount]);

    // Machine selection persistence
    React.useEffect(() => {
        if (!selectedMachineId && machines.length > 0) {
            const savedMachineId = mmkv.getString(SELECTED_MACHINE_KEY);
            const savedMachineExists = savedMachineId && machines.some(m => m.id === savedMachineId);
            setSelectedMachineId(savedMachineExists ? savedMachineId : machines[0].id);
        }
    }, [machines, selectedMachineId]);

    React.useEffect(() => {
        if (selectedMachineId) {
            safeMmkvSet(mmkv, SELECTED_MACHINE_KEY, selectedMachineId);
        }
    }, [selectedMachineId]);

    // Tab persistence
    React.useEffect(() => {
        safeMmkvSet(mmkv, SELECTED_TAB_KEY, activeTab);
    }, [activeTab]);

    // Clean up debounce timer on unmount
    React.useEffect(() => {
        return () => {
            if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
        };
    }, []);

    // Load sessions when tab or machine changes
    React.useEffect(() => {
        if (!selectedMachineId) {
            setSessions(null);
            setTotalCount(null);
            return;
        }

        let isMounted = true;
        setLoading(true);
        setLoadingMore(false);
        loadMoreInFlightRef.current = false;
        lastRequestedOffsetRef.current = null;

        // Clear preview state on tab change
        setPreviewEntry(null);
        setPreviewMessages(null);
        lastPreviewSessionIdRef.current = null;

        const fetchSessionsPage = async (options: { offset: number; limit: number; query?: string; waitForRefresh?: boolean }): Promise<{ sessions: AgentSessionIndexEntry[]; total: number; fromCache?: boolean }> => {
            if (activeTab === 'claude') {
                const data = await machineListClaudeSessions(selectedMachineId, options);
                return {
                    ...data,
                    sessions: data.sessions.map((s) => ({
                        sessionId: s.sessionId,
                        agent: 'claude' as const,
                        originalPath: s.originalPath,
                        title: s.title,
                        updatedAt: s.updatedAt,
                        messageCount: s.messageCount,
                        gitBranch: s.gitBranch,
                        projectId: s.projectId,
                    })),
                };
            }
            if (activeTab === 'gemini') {
                return machineListGeminiSessions(selectedMachineId, options);
            }
            if (activeTab === 'antigravity') {
                return machineListAntigravitySessions(selectedMachineId, options);
            }
            if (activeTab === 'deepseek') {
                return machineListDeepSeekSessions(selectedMachineId, options);
            }
            if (activeQoderBuild) {
                return machineListQoderSessions(selectedMachineId, activeQoderBuild, options);
            }
            return machineListCodexSessions(selectedMachineId, options);
        };

        const loadSessions = async () => {
            try {
                const data = await fetchSessionsPage({ offset: 0, limit: pageSize, query: searchQuery || undefined });
                if (!isMounted) return;

                setSessions(data.sessions);
                setTotalCount(data.total);
                setLoading(false);

                // If data was from cache, request fresh data in background
                if (data.fromCache) {
                    const freshData = await fetchSessionsPage({ offset: 0, limit: pageSize, query: searchQuery || undefined, waitForRefresh: true });
                    if (!isMounted) return;
                    setSessions(freshData.sessions);
                    setTotalCount(freshData.total);
                }
            } catch (error) {
                if (!isMounted) return;
                console.error(`Failed to load ${activeTab} sessions`, error);
                Modal.alert(t('common.error'), t('agentHistory.loadFailed'));
                setSessions([]);
                setTotalCount(0);
                setLoading(false);
            }
        };

        loadSessions();
        return () => { isMounted = false; };
    }, [selectedMachineId, activeTab, searchTrigger]);

    // Load more (pagination)
    const handleLoadMore = React.useCallback(() => {
        if (!selectedMachineId || loading || loadingMore || !sessions || !hasMore) return;
        if (loadMoreInFlightRef.current) return;
        const offset = sessions.length;
        if (lastRequestedOffsetRef.current === offset) return;

        loadMoreInFlightRef.current = true;
        lastRequestedOffsetRef.current = offset;
        setLoadingMore(true);

        const loadMore = async () => {
            try {
                if (activeTab === 'claude') {
                    const data = await machineListClaudeSessions(selectedMachineId, { offset, limit: pageSize, query: searchQuery || undefined });
                    const mapped: AgentSessionIndexEntry[] = data.sessions.map(s => ({
                        sessionId: s.sessionId,
                        agent: 'claude' as const,
                        originalPath: s.originalPath,
                        title: s.title,
                        updatedAt: s.updatedAt,
                        messageCount: s.messageCount,
                        gitBranch: s.gitBranch,
                        projectId: s.projectId,
                    }));
                    setSessions(prev => prev ? prev.concat(mapped) : mapped);
                    setTotalCount(data.total);
                } else if (activeTab === 'gemini') {
                    const data = await machineListGeminiSessions(selectedMachineId, { offset, limit: pageSize, query: searchQuery || undefined });
                    setSessions(prev => prev ? prev.concat(data.sessions) : data.sessions);
                    setTotalCount(data.total);
                } else if (activeTab === 'antigravity') {
                    const data = await machineListAntigravitySessions(selectedMachineId, { offset, limit: pageSize, query: searchQuery || undefined });
                    setSessions(prev => prev ? prev.concat(data.sessions) : data.sessions);
                    setTotalCount(data.total);
                } else if (activeTab === 'deepseek') {
                    const data = await machineListDeepSeekSessions(selectedMachineId, { offset, limit: pageSize, query: searchQuery || undefined });
                    setSessions(prev => prev ? prev.concat(data.sessions) : data.sessions);
                    setTotalCount(data.total);
                } else if (activeQoderBuild) {
                    const data = await machineListQoderSessions(selectedMachineId, activeQoderBuild, { offset, limit: pageSize, query: searchQuery || undefined });
                    setSessions(prev => prev ? prev.concat(data.sessions) : data.sessions);
                    setTotalCount(data.total);
                } else {
                    const data = await machineListCodexSessions(selectedMachineId, { offset, limit: pageSize, query: searchQuery || undefined });
                    setSessions(prev => prev ? prev.concat(data.sessions) : data.sessions);
                    setTotalCount(data.total);
                }
            } catch (error) {
                console.error(`Failed to load more ${activeTab} sessions`, error);
            } finally {
                setLoadingMore(false);
                loadMoreInFlightRef.current = false;
            }
        };

        loadMore();
    }, [selectedMachineId, sessions, hasMore, loading, loadingMore, activeTab, pageSize, searchQuery]);

    const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        if (!hasMore || loadingMore || loading) return;
        const { layoutMeasurement, contentOffset, contentSize } = event.nativeEvent;
        const paddingToBottom = 120;
        if (layoutMeasurement.height + contentOffset.y >= contentSize.height - paddingToBottom) {
            handleLoadMore();
        }
    }, [hasMore, loadingMore, loading, handleLoadMore]);

    // Preview
    const handleOpenPreview = React.useCallback(async (entry: AgentSessionIndexEntry) => {
        if (!selectedMachineId) return;

        const isSameSession = lastPreviewSessionIdRef.current === entry.sessionId;
        setPreviewEntry(entry);

        if (isSameSession && previewMessages !== null) return;

        lastPreviewSessionIdRef.current = entry.sessionId;
        setPreviewMessages(null);
        setPreviewLoading(true);

        const startTime = Date.now();
        const animationDuration = 700;

        try {
            let result: { messages: ClaudeSessionPreviewMessage[] };

            if (entry.agent === 'claude' && entry.projectId) {
                result = await machineGetClaudeSessionPreview(
                    selectedMachineId, entry.projectId, entry.sessionId, { limit: 30 }
                );
            } else if (entry.agent === 'gemini') {
                result = await machineGetGeminiSessionPreview(
                    selectedMachineId, entry.sessionId, { limit: 30 }
                );
            } else if (entry.agent === 'antigravity') {
                result = await machineGetAntigravitySessionPreview(
                    selectedMachineId, entry.sessionId, { limit: 30 }
                );
            } else if (entry.agent === 'deepseek') {
                result = await machineGetDeepSeekSessionPreview(
                    selectedMachineId, entry.sessionId, { limit: 30 }
                );
            } else if (entry.agent === 'qoder') {
                result = await machineGetQoderSessionPreview(
                    selectedMachineId, entry.sessionId, entry.qoderBuild ?? 'intl', { limit: 30 }
                );
            } else {
                result = await machineGetCodexSessionPreview(
                    selectedMachineId, entry.sessionId, { limit: 30 }
                );
            }

            const elapsed = Date.now() - startTime;
            const remainingDelay = Math.max(0, animationDuration - elapsed);
            if (remainingDelay > 0) {
                await new Promise(resolve => setTimeout(resolve, remainingDelay));
            }

            setPreviewMessages(result.messages);
        } catch (error) {
            console.error('Failed to load preview', error);
            const elapsed = Date.now() - startTime;
            const remainingDelay = Math.max(0, animationDuration - elapsed);
            if (remainingDelay > 0) {
                await new Promise(resolve => setTimeout(resolve, remainingDelay));
            }
            setPreviewMessages([]);
        } finally {
            setPreviewLoading(false);
        }
    }, [selectedMachineId, previewMessages]);

    const handleClosePreview = React.useCallback(() => {
        setPreviewEntry(null);
    }, []);

    // Resume
    const handleResume = React.useCallback(async (entry: AgentSessionIndexEntry) => {
        if (!selectedMachineId || resumingSessionId) return;
        if (!entry.originalPath) {
            Modal.alert(t('common.error'), t('claudeHistory.pathUnavailable'));
            return;
        }
        const provider = t(`agentInput.agent.${agentChoiceOf(entry.agent, entry.qoderBuild)}`);
        const confirmed = await Modal.confirm(
            t('sessionHistory.resumeConfirmTitle'),
            t('sessionHistory.resumeConfirmMessage', { provider }),
            { confirmText: t('common.continue'), cancelText: t('common.cancel') }
        );
        if (!confirmed) return;

        setResumingSessionId(entry.sessionId);
        try {
            const sessionTitle = entry.title?.trim();
            let resumeSessionId: string | undefined;
            const agent = entry.agent;

            if (agent === 'claude') {
                const forkResult = await machineForkClaudeSession(selectedMachineId, entry.sessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            } else if (agent === 'gemini') {
                const forkResult = await machineForkGeminiSession(selectedMachineId, entry.sessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            } else if (agent === 'antigravity') {
                const forkResult = await machineForkAntigravitySession(selectedMachineId, entry.sessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            } else if (agent === 'deepseek') {
                const forkResult = await machineForkDeepSeekSession(selectedMachineId, entry.sessionId);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            } else if (agent === 'qoder') {
                const forkResult = await machineForkQoderSession(selectedMachineId, entry.sessionId, entry.originalPath, entry.qoderBuild);
                if (!forkResult.success || !forkResult.newSessionId) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newSessionId;
            } else {
                const forkResult = await machineForkCodexSession(selectedMachineId, entry.sessionId);
                if (!forkResult.success || !forkResult.newFilePath) {
                    Modal.alert(t('common.error'), forkResult.errorMessage || t('agentHistory.resumeFailed'));
                    return;
                }
                resumeSessionId = forkResult.newFilePath;
            }

            const result = await machineSpawnNewSession({
                machineId: selectedMachineId,
                directory: entry.originalPath,
                approvedNewDirectoryCreation: false,
                agent,
                qoderBuild: entry.qoderBuild,
                resumeSessionId,
                sessionTitle: sessionTitle || undefined,
                forkedFrom: sessionTitle ? { title: sessionTitle } : undefined,
                skipForkSession: true,
            });

            if (result.type === 'requestToApproveDirectoryCreation') {
                Modal.alert(t('common.error'), t('claudeHistory.directoryNotFound'));
                return;
            }

            if (result.type === 'error') {
                Modal.alert(t('common.error'), result.errorMessage || t('agentHistory.resumeFailed'));
                return;
            }

            if (result.type === 'success') {
                await sync.refreshSessions();
                router.push(`/session/${result.sessionId}`, {
                    dangerouslySingular() {
                        return 'session';
                    },
                });
            }
        } catch (error) {
            console.error('Failed to resume session', error);
            Modal.alert(t('common.error'), t('agentHistory.resumeFailed'));
        } finally {
            setResumingSessionId(null);
        }
    }, [selectedMachineId, resumingSessionId, router]);

    const handleResumeFromPreview = React.useCallback(() => {
        if (previewEntry) {
            handleClosePreview();
            handleResume(previewEntry);
        }
    }, [previewEntry, handleClosePreview, handleResume]);

    const machineMenuItems = React.useMemo<ActionMenuItem[]>(() => machines.map((machine) => ({
        label: machine.metadata?.displayName || machine.metadata?.host || 'Unknown',
        selected: machine.id === selectedMachineId,
        onPress: () => setSelectedMachineId(machine.id),
    })), [machines, selectedMachineId]);

    const agentMenuItems = React.useMemo<ActionMenuItem[]>(() => AGENT_TABS.map((tab) => ({
        label: tab.label(),
        selected: activeTab === tab.key,
        onPress: () => { setActiveTab(tab.key); setSearchQuery(''); },
    })), [activeTab]);

    const closeMachineMenu = React.useCallback(() => setMachineMenuVisible(false), []);
    const closeAgentMenu = React.useCallback(() => setAgentMenuVisible(false), []);

    return (
        <ItemList style={{ paddingTop: 0 }} onScroll={handleScroll} scrollEventThrottle={200}>
            <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }}>
                {/* Search box */}
                <View style={filterStyles.searchContainer}>
                    <SearchField
                        value={searchQuery}
                        onChangeText={(text) => {
                            setSearchQuery(text);
                            if (searchDebounceRef.current) clearTimeout(searchDebounceRef.current);
                            searchDebounceRef.current = setTimeout(() => {
                                setSearchTrigger(prev => prev + 1);
                            }, 300);
                        }}
                        onClear={() => {
                            setSearchQuery('');
                            setSearchTrigger(prev => prev + 1);
                        }}
                        placeholder={t('agentHistory.searchPlaceholder')}
                    />
                </View>

                {/* Device & Agent filter triggers */}
                <View style={filterStyles.filterRow}>
                    <NativeMenu
                        items={machineMenuItems}
                        style={filterStyles.filterTrigger}
                        onFallbackOpen={() => setMachineMenuVisible(true)}
                    >
                        <Ionicons name="desktop-outline" size={16} color={theme.colors.textSecondary} style={{ marginRight: 6 }} />
                        <Text style={filterStyles.filterTriggerText} numberOfLines={1}>
                            {selectedMachine
                                ? (selectedMachine.metadata?.displayName || selectedMachine.metadata?.host || 'Unknown')
                                : t('claudeHistory.noMachines')}
                        </Text>
                        <Ionicons name="chevron-down" size={14} color={theme.colors.textSecondary} />
                    </NativeMenu>

                    <NativeMenu
                        items={agentMenuItems}
                        style={filterStyles.filterTrigger}
                        onFallbackOpen={() => setAgentMenuVisible(true)}
                    >
                        <Image
                            source={agentIcons[activeAgent]}
                            style={{ width: 16, height: 16, marginRight: 6 }}
                            contentFit="contain"
                            tintColor={activeAgent === 'codex' || activeAgent === 'qoder' ? theme.colors.text : undefined}
                        />
                        <Text style={filterStyles.filterTriggerText} numberOfLines={1}>
                            {AGENT_TABS.find(tab => tab.key === activeTab)?.label() || activeTab}
                        </Text>
                        <Ionicons name="chevron-down" size={14} color={theme.colors.textSecondary} />
                    </NativeMenu>
                </View>

                {/* Loading / empty state */}
                {(loading || (sessions && sessions.length === 0)) && (
                    <ItemGroup title={t('agentHistory.title')}>
                        {loading && (
                            <View style={{ paddingVertical: 24, alignItems: 'center' }}>
                                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                            </View>
                        )}
                        {!loading && sessions && sessions.length === 0 && (
                            <View style={{ paddingVertical: 24, paddingHorizontal: 16 }}>
                                <Text style={{ color: theme.colors.textSecondary }}>
                                    {t('agentHistory.empty')}
                                </Text>
                            </View>
                        )}
                    </ItemGroup>
                )}

                {/* Session list grouped by date */}
                {!loading && (
                    <HistorySessionList
                        groups={groupedSessions}
                        homeDir={selectedMachine?.metadata?.homeDir}
                        resumingSessionId={resumingSessionId}
                        onOpenPreview={handleOpenPreview}
                        onResume={handleResume}
                    />
                )}
                {loadingMore && (
                    <View style={{ paddingVertical: 16, alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                )}
            </View>

            <SessionPreviewSheet
                visible={previewEntry !== null}
                entry={previewEntry}
                messages={previewMessages}
                loading={previewLoading}
                onClose={handleClosePreview}
                onResume={handleResumeFromPreview}
            />

            <ActionMenuModal
                visible={machineMenuVisible}
                title={t('settings.machines')}
                items={machineMenuItems}
                onClose={closeMachineMenu}
            />

            <ActionMenuModal
                visible={agentMenuVisible}
                title={t('agentHistory.title')}
                items={agentMenuItems}
                onClose={closeAgentMenu}
            />
        </ItemList>
    );
}
