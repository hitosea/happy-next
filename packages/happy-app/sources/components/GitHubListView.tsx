import * as React from 'react';
import { View, FlatList, Pressable, RefreshControl, Platform, Linking, AppState, Modal, ActivityIndicator } from 'react-native';
import * as WebBrowser from 'expo-web-browser';
import { Text } from '@/components/StyledText';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { BottomSheetModal, BottomSheetFlatList } from '@gorhom/bottom-sheet';
import { AppBottomSheet } from '@/components/AppBottomSheet';
import { sheetFill } from '@/components/glassSheet';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { useGithubRepos, useGithubIssues, useGithubPulls, useGithubWorkIssues, useGithubWorkPulls, clearGithubCache } from '@/hooks/useGithubData';
import { formatTimeAgo, getLanguageColor, labelColors, ISSUE_FILTERS, PR_FILTERS } from '@/data/repoUtils';
import type { IssueFilter, PRFilter } from '@/data/repoUtils';
import type { RepoInfo, RepoIssue, RepoPR } from '@/data/mockRepos';
import { layout } from '@/components/layout';
import { useAuth } from '@/auth/AuthContext';
import { useHappyAction } from '@/hooks/useHappyAction';
import { getGitHubOAuthParams } from '@/sync/apiGithub';
import { Image } from 'expo-image';
import { useMainTabBottomPadding } from '@/hooks/useMainTabBottomPadding';
import { useSoftHeaderInset } from '@/components/navigation/softHeader';
import { FilterChipRow, IssueIcon, PullRequestIcon } from '@/components/repos';
import type { GithubIssueScope, GithubPullScope } from '@/sync/apiGithubData';
import { NativeMenu } from '@/components/NativeMenu';
import { SearchField, searchFieldMetrics } from '@/components/SearchField';
import type { ActionMenuItem } from '@/components/ActionMenu';
import { PressHighlight } from '@/components/PressHighlight';

type ActiveTab = 'issues' | 'pulls';

function getIssueApiState(filter: IssueFilter): 'open' | 'closed' | 'all' {
    if (filter === 'all') return 'all';
    return filter;
}

function getPRApiState(filter: PRFilter): 'open' | 'closed' | 'all' {
    if (filter === 'all') return 'all';
    if (filter === 'merged') return 'closed';
    return filter;
}

function getStateColor(state: string, theme: ReturnType<typeof useUnistyles>['theme']): string {
    switch (state) {
        case 'open': return theme.colors.repo.stateOpen;
        case 'closed': return theme.colors.repo.stateClosed;
        case 'merged': return theme.colors.repo.stateMerged;
        default: return theme.colors.textSecondary;
    }
}

const IssueRow = React.memo(({ item, onPress, theme }: { item: RepoIssue; onPress: () => void; theme: any }) => (
    <Pressable
        style={({ hovered }: any) => [issueStyles.row, Platform.OS === 'web' && hovered && { backgroundColor: theme.colors.sessionList.rowHover }]}
        onPress={onPress}
    >
        {({ pressed }) => (<>
        {pressed && <PressHighlight style={issueStyles.highlight} />}
        <View style={issueStyles.icon}>
            <IssueIcon size={18} color={getStateColor(item.state, theme)} state={item.state} />
        </View>
        <View style={issueStyles.content}>
            <Text style={[issueStyles.title, item.state === 'closed' && { color: theme.colors.textSecondary }]}>
                {item.title}
            </Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginTop: 4 }}>
                <Text style={[issueStyles.meta, { color: theme.colors.textSecondary, marginTop: 0 }]}>
                    {item.repositoryFullName ? `${item.repositoryFullName} · ` : ''}#{item.number} · {formatTimeAgo(item.createdAt)} · @{item.author}
                </Text>
            </View>
            {item.labels.length > 0 && (
                <View style={issueStyles.labelsRow}>
                    {item.labels.map((label) => {
                        const lc = labelColors(label.color);
                        return (
                            <View key={label.name} style={[issueStyles.labelPill, { backgroundColor: lc.bg }]}>
                                <Text style={[issueStyles.labelText, { color: lc.text }]}>{label.name}</Text>
                            </View>
                        );
                    })}
                </View>
            )}
        </View>
        <View pointerEvents="none" style={issueStyles.divider} />
        </>)}
    </Pressable>
));

const PRRow = React.memo(({ item, onPress, theme }: { item: RepoPR; onPress: () => void; theme: any }) => (
    <Pressable
        style={({ hovered }: any) => [issueStyles.row, Platform.OS === 'web' && hovered && { backgroundColor: theme.colors.sessionList.rowHover }]}
        onPress={onPress}
    >
        {({ pressed }) => (<>
        {pressed && <PressHighlight style={issueStyles.highlight} />}
        <View style={issueStyles.icon}>
            <PullRequestIcon state={item.status} size={18} color={getStateColor(item.status, theme)} />
        </View>
        <View style={issueStyles.content}>
            <Text style={[issueStyles.title, item.status !== 'open' && { color: theme.colors.textSecondary }]}>
                {item.title}
            </Text>
            <Text style={[issueStyles.meta, { color: theme.colors.textSecondary }]}>
                {item.repositoryFullName ? `${item.repositoryFullName} · ` : ''}#{item.number} · {formatTimeAgo(item.createdAt)} · @{item.author}
                {item.headRefName ? ` → ${item.headRefName}` : ''}
            </Text>
        </View>
        <View pointerEvents="none" style={issueStyles.divider} />
        </>)}
    </Pressable>
));

const TokenExpiredCard = React.memo(({ onReconnect, loading }: { onReconnect: () => void; loading: boolean }) => {
    const { theme } = useUnistyles();
    return (
        <View style={[styles.tokenExpiredCard, { backgroundColor: theme.colors.surface }]}>
            <Ionicons name="alert-circle-outline" size={40} color={theme.colors.warning ?? '#e6a700'} />
            <Text style={[styles.tokenExpiredTitle, { color: theme.colors.text }]}>
                {t('github.tokenExpired')}
            </Text>
            <Text style={[styles.tokenExpiredDesc, { color: theme.colors.textSecondary }]}>
                {t('github.tokenExpiredDesc')}
            </Text>
            <Pressable
                style={[styles.reconnectButton, { backgroundColor: theme.colors.button.primary.background }, loading && { opacity: 0.6 }]}
                onPress={onReconnect}
                disabled={loading}
            >
                <Text style={[styles.reconnectButtonText, { color: theme.colors.button.primary.tint }]}>
                    {loading ? t('github.connecting') : t('github.reconnect')}
                </Text>
            </Pressable>
        </View>
    );
});

const RepoPickerRow = React.memo(({ item, isSelected, onPress, theme }: {
    item: RepoInfo; isSelected: boolean; onPress: () => void; theme: any;
}) => {
    const langColor = getLanguageColor(theme, item.language);
    return (
        <Pressable
            style={[styles.repoItem, isSelected && { backgroundColor: sheetFill(theme.colors.surfaceHigh) }]}
            onPress={onPress}
        >
            {item.ownerAvatarUrl ? (
                <Image
                    source={{ uri: item.ownerAvatarUrl }}
                    style={{ width: 32, height: 32, borderRadius: 8 }}
                />
            ) : (
                <View style={[styles.repoAvatar, { backgroundColor: sheetFill(theme.colors.surfaceHigh) }]}>
                    <Text style={[styles.repoAvatarText, { color: theme.colors.text }]}>
                        {(item.name || item.fullName)[0].toUpperCase()}
                    </Text>
                </View>
            )}
            <View style={styles.repoItemContent}>
                <View style={styles.repoItemNameRow}>
                    <Text style={[styles.repoItemOwner, { color: theme.colors.textSecondary }]} numberOfLines={1}>
                        {item.owner}/
                    </Text>
                    <Text style={[styles.repoItemName, { color: theme.colors.text }]} numberOfLines={1}>
                        {item.name}
                    </Text>
                    {item.isPrivate && (
                        <Ionicons name="lock-closed" size={11} color={theme.colors.textSecondary} style={{ marginLeft: 4 }} />
                    )}
                </View>
                <View style={styles.repoItemMeta}>
                    {item.language ? (
                        <View style={styles.repoItemLang}>
                            <View style={[styles.langDot, { backgroundColor: langColor }]} />
                            <Text style={[styles.repoItemMetaText, { color: theme.colors.textSecondary }]}>{item.language}</Text>
                        </View>
                    ) : null}
                    <Text style={[styles.repoItemMetaText, { color: theme.colors.textSecondary }]}>
                        {item.openIssuesCount} issues
                    </Text>
                    <Text style={[styles.repoItemMetaText, { color: theme.colors.textSecondary }]}>·</Text>
                    <Text style={[styles.repoItemMetaText, { color: theme.colors.textSecondary }]}>
                        {item.openPRsCount} PRs
                    </Text>
                </View>
            </View>
            {isSelected && (
                <Ionicons name="checkmark" size={18} color={theme.colors.repo.stateOpen} />
            )}
        </Pressable>
    );
});

interface GitHubListViewProps {
    onRepoChange?: (repo: string | null) => void;
    repoPickerTriggerRef?: React.MutableRefObject<(() => void) | null>;
}

// Keep live typing state inside AppBottomSheet so SearchField updates stay inside
// @gorhom/portal's PortalHost subtree and never cross BottomSheetModal's passive useEffect.
const RepoPickerSearchField = React.memo(({
    initialValue,
    onDebouncedChange,
    placeholder,
}: {
    initialValue: string;
    onDebouncedChange: (value: string) => void;
    placeholder: string;
}) => {
    const [repoSearch, setRepoSearch] = React.useState(initialValue);
    const lastEmittedRef = React.useRef(initialValue);

    React.useEffect(() => {
        if (repoSearch === lastEmittedRef.current) return;
        const timer = setTimeout(() => {
            lastEmittedRef.current = repoSearch;
            onDebouncedChange(repoSearch);
        }, 300);
        return () => clearTimeout(timer);
    }, [repoSearch, onDebouncedChange]);

    return (
        <SearchField
            inSheet
            value={repoSearch}
            onChangeText={setRepoSearch}
            placeholder={placeholder}
        />
    );
});

export const GitHubListView = React.memo(({ onRepoChange, repoPickerTriggerRef }: GitHubListViewProps) => {
    const { theme } = useUnistyles();
    const router = useRouter();
    const auth = useAuth();
    const tabBottomPadding = useMainTabBottomPadding();
    const softHeaderInset = useSoftHeaderInset();

    const [debouncedRepoSearch, setDebouncedRepoSearch] = React.useState('');

    const { data: repos, loading: reposLoading, refreshing: reposRefreshing, loadingMore: reposLoadingMore, hasMore: reposHasMore, totalCount: reposTotalCount, loadMore: loadMoreRepos, refresh: refreshRepos, tokenExpired } = useGithubRepos({
        search: debouncedRepoSearch || undefined,
    });

    const [activeTab, setActiveTab] = React.useState<ActiveTab>('issues');
    const [issueFilter, setIssueFilter] = React.useState<IssueFilter>('open');
    const [prFilter, setPRFilter] = React.useState<PRFilter>('open');
    const [issueScope, setIssueScope] = React.useState<GithubIssueScope>('all');
    const [pullScope, setPullScope] = React.useState<GithubPullScope>('all');
    const [searchQuery, setSearchQuery] = React.useState('');
    const [debouncedSearchQuery, setDebouncedSearchQuery] = React.useState('');
    const [filterPopoverVisible, setFilterPopoverVisible] = React.useState(false);
    const [selectedRepo, setSelectedRepo] = React.useState<string | null>(null);

    const repoPickerRef = React.useRef<BottomSheetModal>(null);

    React.useEffect(() => {
        if (repoPickerTriggerRef) {
            repoPickerTriggerRef.current = () => repoPickerRef.current?.present();
            return () => { repoPickerTriggerRef.current = null; };
        }
    }, [repoPickerTriggerRef]);

    React.useEffect(() => {
        onRepoChange?.(selectedRepo);
    }, [selectedRepo, onRepoChange]);

    React.useEffect(() => {
        const timer = setTimeout(() => setDebouncedSearchQuery(searchQuery), 300);
        return () => clearTimeout(timer);
    }, [searchQuery]);

    const isGlobal = selectedRepo === null;

    const [owner, repoName] = React.useMemo(() => {
        if (!selectedRepo) return ['', ''];
        const parts = selectedRepo.split('/');
        return [parts[0] || '', parts[1] || ''];
    }, [selectedRepo]);

    const repoIssues = useGithubIssues(
        owner, repoName, getIssueApiState(issueFilter), activeTab === 'issues' && !isGlobal
    );

    const repoPulls = useGithubPulls(
        owner, repoName, getPRApiState(prFilter), activeTab === 'pulls' && !isGlobal
    );

    const workIssues = useGithubWorkIssues({
        state: getIssueApiState(issueFilter),
        scope: issueScope,
        search: debouncedSearchQuery || undefined,
        enabled: isGlobal,
    });

    const workPulls = useGithubWorkPulls({
        state: prFilter,
        scope: pullScope,
        search: debouncedSearchQuery || undefined,
        enabled: isGlobal,
    });

    const issueResult = isGlobal ? workIssues : repoIssues;
    const pullResult = isGlobal ? workPulls : repoPulls;
    const issues = issueResult.data;
    const pulls = pullResult.data;

    const filteredPulls = React.useMemo(() => {
        if (isGlobal || prFilter !== 'merged') return pulls;
        return pulls.filter((p) => p.status === 'merged');
    }, [isGlobal, pulls, prFilter]);

    const filteredIssues = React.useMemo(() => {
        if (!searchQuery) return issues;
        const q = searchQuery.toLowerCase();
        return issues.filter((i) => i.title.toLowerCase().includes(q) || `#${i.number}`.includes(q));
    }, [issues, searchQuery]);

    const filteredPRs = React.useMemo(() => {
        if (!searchQuery) return filteredPulls;
        const q = searchQuery.toLowerCase();
        return filteredPulls.filter((p) => p.title.toLowerCase().includes(q) || `#${p.number}`.includes(q));
    }, [filteredPulls, searchQuery]);

    // Keep rendered items visible while a refresh/background query is running.
    // The repository picker and the active list load independently.
    const activeItems = activeTab === 'issues' ? issues : filteredPRs;
    const isLoading = activeItems.length === 0 && (activeTab === 'issues' ? issueResult.loading : pullResult.loading);

    const [isPullRefreshing, setIsPullRefreshing] = React.useState(false);
    const handleRefresh = React.useCallback(async () => {
        setIsPullRefreshing(true);
        try {
            if (isGlobal) {
                // Refresh both global queries so a failed switcher count can be retried.
                await Promise.all([refreshRepos(), workIssues.refresh(), workPulls.refresh()]);
            } else {
                await Promise.all([
                    refreshRepos(),
                    activeTab === 'issues' ? issueResult.refresh() : pullResult.refresh(),
                ]);
            }
        } finally {
            setIsPullRefreshing(false);
        }
    }, [activeTab, isGlobal, issueResult.refresh, pullResult.refresh, refreshRepos, workIssues.refresh, workPulls.refresh]);

    const handleIssuePress = React.useCallback((item: RepoIssue) => {
        const repository = item.repositoryFullName ?? selectedRepo;
        if (!repository) return;
        const [itemOwner, itemRepo] = repository.split('/');
        if (itemOwner && itemRepo) router.push(`/repos/${itemOwner}/${itemRepo}/issue/${item.number}`);
    }, [router, selectedRepo]);

    const handlePRPress = React.useCallback((item: RepoPR) => {
        const repository = item.repositoryFullName ?? selectedRepo;
        if (!repository) return;
        const [itemOwner, itemRepo] = repository.split('/');
        if (itemOwner && itemRepo) router.push(`/repos/${itemOwner}/${itemRepo}/pulls/${item.number}`);
    }, [router, selectedRepo]);

    const [reconnecting, handleReconnect] = useHappyAction(async () => {
        if (!auth.credentials) return;
        if (Platform.OS === 'web') {
            const params = await getGitHubOAuthParams(auth.credentials);
            await Linking.openURL(params.url);
            await new Promise<void>((resolve) => {
                const onFocus = () => {
                    window.removeEventListener('focus', onFocus);
                    setTimeout(resolve, 1500);
                };
                window.addEventListener('focus', onFocus);
            });
        } else {
            const callbackUrl = 'happy://github-callback';
            const params = await getGitHubOAuthParams(auth.credentials, callbackUrl);
            if (Platform.OS === 'android') {
                const subs: Array<{ remove(): void }> = [];
                try {
                    const done = new Promise<void>((resolve) => {
                        let settled = false;
                        subs.push(Linking.addEventListener('url', (event: { url: string }) => {
                            if (!settled && event.url.startsWith(callbackUrl)) {
                                settled = true;
                                resolve();
                            }
                        }));
                        subs.push(AppState.addEventListener('change', (state) => {
                            if (state === 'active' && !settled) {
                                setTimeout(() => { if (!settled) { settled = true; resolve(); } }, 2000);
                            }
                        }));
                    });
                    await WebBrowser.openBrowserAsync(params.url);
                    await done;
                } finally {
                    subs.forEach((s) => s.remove());
                }
            } else {
                const result = await WebBrowser.openAuthSessionAsync(params.url, callbackUrl);
                if (result.type === WebBrowser.WebBrowserResultType.CANCEL || result.type === WebBrowser.WebBrowserResultType.DISMISS) {
                    return;
                }
            }
        }
        clearGithubCache();
        refreshRepos();
        issueResult.refresh();
        pullResult.refresh();
    }, { timeoutMs: 35_000 });

    const handleSelectRepo = React.useCallback((repo: RepoInfo | null) => {
        setSelectedRepo(repo?.fullName ?? null);
        setSearchQuery('');
        repoPickerRef.current?.dismiss();
    }, []);

    const renderIssueItem = React.useCallback(({ item }: { item: RepoIssue }) => (
        <IssueRow item={item} onPress={() => handleIssuePress(item)} theme={theme} />
    ), [handleIssuePress, theme]);

    const renderPRItem = React.useCallback(({ item }: { item: RepoPR }) => (
        <PRRow item={item} onPress={() => handlePRPress(item)} theme={theme} />
    ), [handlePRPress, theme]);

    const filters = activeTab === 'issues' ? ISSUE_FILTERS : PR_FILTERS;
    const currentFilter = activeTab === 'issues' ? issueFilter : prFilter;
    const setFilter = activeTab === 'issues'
        ? (f: string) => setIssueFilter(f as IssueFilter)
        : (f: string) => setPRFilter(f as PRFilter);

    const filterLabels: Record<string, string> = {
        all: t('github.all'),
        open: t('github.open'),
        closed: t('github.closed'),
        merged: t('github.merged'),
    };
    const filterMenuItems: ActionMenuItem[] = filters.map((f) => ({
        label: filterLabels[f.key],
        selected: f.key === currentFilter,
        onPress: () => setFilter(f.key),
    }));


    const emptyText = activeTab === 'issues' ? t('github.noIssues') : t('github.noPullRequests');
    const activeResult = activeTab === 'issues' ? issueResult : pullResult;

    const renderEmptyState = () => {
        if (isPullRefreshing) return null;
        if (isLoading) return <ActivityIndicator size="small" color={theme.colors.textSecondary} style={{ marginTop: 40 }} />;
        if (activeResult.error) {
            return (
                <View style={styles.emptyContainer}>
                    <Ionicons name="cloud-offline-outline" size={40} color={theme.colors.status.error} />
                    <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>
                        {t('errors.serverError')}
                    </Text>
                    <Pressable
                        style={[styles.retryButton, { backgroundColor: theme.colors.text }]}
                        onPress={activeResult.refresh}
                    >
                        <Ionicons name="refresh" size={15} color={theme.colors.groupped.background} />
                        <Text style={[styles.retryButtonText, { color: theme.colors.groupped.background }]}>
                            {t('common.retry')}
                        </Text>
                    </Pressable>
                </View>
            );
        }
        return (
            <View style={styles.emptyContainer}>
                <Ionicons
                    name={activeTab === 'issues' ? 'alert-circle-outline' : 'git-pull-request-outline'}
                    size={40}
                    color={theme.colors.textSecondary}
                />
                <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>{emptyText}</Text>
            </View>
        );
    };

    const otherTab = activeTab === 'issues' ? 'pulls' : 'issues';
    const otherTabLabel = activeTab === 'issues' ? t('github.prs') : t('github.issues');
    // Global counts come from each search's totalCount; repository counts are
    // already included in the repository list response.
    const selectedRepoInfo = repos.find((r) => r.fullName === selectedRepo);
    const issuesCount = isGlobal
        ? workIssues.totalCount
        : (selectedRepoInfo?.openIssuesCount ?? issues.length);
    const pullsCount = isGlobal
        ? workPulls.totalCount
        : (selectedRepoInfo?.openPRsCount ?? filteredPulls.length);
    const otherTabCount = isGlobal
        ? (activeTab === 'issues' ? pullsCount : issuesCount)
        : (activeTab === 'issues' ? selectedRepoInfo?.openPRsCount : selectedRepoInfo?.openIssuesCount);
    const otherTabCountLoading = isGlobal
        ? (activeTab === 'issues' ? workPulls.loading : workIssues.loading)
        : reposLoading;
    // Explicit refreshes replace the stale count with a spinner; silent
    // revalidation keeps showing the cached count.
    const otherTabCountRefreshing = isGlobal
        ? (activeTab === 'issues' ? workPulls.refreshing : workIssues.refreshing)
        : reposRefreshing;
    const currentTabLabel = activeTab === 'issues' ? t('github.issues') : t('github.pullRequests');
    const currentCount = activeTab === 'issues' ? issuesCount : pullsCount;

    const listHeader = (
        <View style={styles.listHeader}>
            <View style={styles.headlineRow}>
                <View style={styles.headlineLabelGroup}>
                    <Text
                        style={[styles.headlineTitle, { color: theme.colors.text }]}
                        numberOfLines={1}
                        adjustsFontSizeToFit
                        minimumFontScale={0.55}
                    >
                        {currentTabLabel}
                    </Text>
                    <Text
                        style={[styles.headlineCount, { color: theme.colors.textSecondary }]}
                        numberOfLines={1}
                        adjustsFontSizeToFit
                    >
                        {typeof currentCount === 'number' ? currentCount : ''}
                    </Text>
                </View>
                <Pressable
                    style={[styles.swapPill, { backgroundColor: theme.colors.surface }]}
                    onPress={() => setActiveTab(otherTab)}
                >
                    <Text style={[styles.swapPillText, { color: theme.colors.textSecondary }]} numberOfLines={1} adjustsFontSizeToFit>
                        {otherTabLabel}
                    </Text>
                    <View style={[styles.swapPillBadge, { backgroundColor: theme.colors.divider }]}>
                        {otherTabCountRefreshing || (otherTabCountLoading && typeof otherTabCount !== 'number') ? (
                            <ActivityIndicator
                                size={Platform.OS === 'ios' ? 'small' : 12}
                                color={theme.colors.textSecondary}
                                style={Platform.OS === 'ios' ? { transform: [{ scale: 0.6 }] } : undefined}
                            />
                        ) : (
                            <Text style={[styles.swapPillBadgeText, { color: theme.colors.textSecondary }]} numberOfLines={1} adjustsFontSizeToFit>
                                {typeof otherTabCount === 'number' ? otherTabCount : '\u2014'}
                            </Text>
                        )}
                    </View>
                    <Text style={[styles.swapPillArrow, { color: theme.colors.textSecondary }]}>→</Text>
                </Pressable>
            </View>

            <View style={styles.searchContainer}>
                <SearchField
                    value={searchQuery}
                    onChangeText={setSearchQuery}
                    placeholder={activeTab === 'issues' ? t('github.searchIssues') : t('github.searchPullRequests')}
                    style={styles.searchField}
                />
                <NativeMenu
                    items={filterMenuItems}
                    style={[styles.filterButton, currentFilter !== 'all' && { backgroundColor: theme.colors.button.primary.background }]}
                    onFallbackOpen={() => setFilterPopoverVisible(true)}
                >
                    <Text
                        style={[styles.filterButtonText, { color: currentFilter === 'all' ? theme.colors.text : theme.colors.button.primary.tint }]}
                        numberOfLines={1}
                    >
                        {filterLabels[currentFilter]}
                    </Text>
                    <Ionicons
                        name="chevron-down"
                        size={12}
                        color={currentFilter === 'all' ? theme.colors.textSecondary : theme.colors.button.primary.tint}
                    />
                </NativeMenu>
            </View>

            {isGlobal && (
                <FilterChipRow
                    bordered={false}
                    filters={activeTab === 'issues' ? [
                        { key: 'all', label: t('github.all') },
                        { key: 'assigned', label: t('github.assignedToMe') },
                        { key: 'created', label: t('github.createdByMe') },
                    ] : [
                        { key: 'all', label: t('github.all') },
                        { key: 'review-requested', label: t('github.reviewRequested') },
                        { key: 'created', label: t('github.createdByMe') },
                    ]}
                    value={activeTab === 'issues' ? issueScope : pullScope}
                    onChange={(value) => activeTab === 'issues'
                        ? setIssueScope(value as GithubIssueScope)
                        : setPullScope(value as GithubPullScope)}
                    style={styles.scopeFilters}
                />
            )}

        </View>
    );

    return (
        <View style={[styles.container, { backgroundColor: theme.colors.groupped.background }]}>
            <Modal
                visible={filterPopoverVisible}
                transparent
                animationType="fade"
                onRequestClose={() => setFilterPopoverVisible(false)}
            >
                <Pressable style={styles.popoverOverlay} onPress={() => setFilterPopoverVisible(false)}>
                    <View
                        style={[styles.filterPopover, { backgroundColor: theme.colors.surface }]}
                        onStartShouldSetResponder={() => true}
                    >
                        {filters.map((f) => (
                            <Pressable
                                key={f.key}
                                style={[
                                    styles.filterPopoverItem,
                                    f.key === currentFilter && { backgroundColor: theme.colors.surfaceHigh },
                                ]}
                                onPress={() => {
                                    setFilter(f.key);
                                    setFilterPopoverVisible(false);
                                }}
                            >
                                <Text style={[styles.filterPopoverText, { color: theme.colors.text }]}>
                                    {filterLabels[f.key]}
                                </Text>
                            </Pressable>
                        ))}
                    </View>
                </Pressable>
            </Modal>

            {(tokenExpired || activeResult.tokenExpired) && !isLoading ? (
                // Not a scroll view, so UIKit does not inset it below the soft header.
                <View style={[styles.listContent, { paddingTop: softHeaderInset }]}>
                    {listHeader}
                    <TokenExpiredCard onReconnect={handleReconnect} loading={reconnecting} />
                </View>
            ) : activeTab === 'issues' ? (
                <FlatList
                    data={filteredIssues}
                    keyExtractor={(item) => `${item.repositoryFullName ?? selectedRepo}-${item.number}`}
                    renderItem={renderIssueItem}
                    ListHeaderComponent={listHeader}
                    contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                    refreshControl={<RefreshControl refreshing={isPullRefreshing} onRefresh={handleRefresh} tintColor={theme.colors.textSecondary} />}
                    contentContainerStyle={[styles.listContent, { maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%', paddingBottom: tabBottomPadding }]}
                    onEndReached={issueResult.hasMore ? issueResult.loadMore : undefined}
                    onEndReachedThreshold={0.5}
                    ListFooterComponent={issueResult.loadingMore ? (
                        <ActivityIndicator style={{ paddingVertical: 16 }} color={theme.colors.textSecondary} />
                    ) : null}
                    ListEmptyComponent={renderEmptyState()}
                />
            ) : (
                <FlatList
                    data={filteredPRs}
                    keyExtractor={(item) => `${item.repositoryFullName ?? selectedRepo}-${item.number}`}
                    renderItem={renderPRItem}
                    ListHeaderComponent={listHeader}
                    contentInsetAdjustmentBehavior={Platform.OS === 'ios' ? 'automatic' : undefined}
                    refreshControl={<RefreshControl refreshing={isPullRefreshing} onRefresh={handleRefresh} tintColor={theme.colors.textSecondary} />}
                    contentContainerStyle={[styles.listContent, { maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%', paddingBottom: tabBottomPadding }]}
                    onEndReached={pullResult.hasMore ? pullResult.loadMore : undefined}
                    onEndReachedThreshold={0.5}
                    ListFooterComponent={pullResult.loadingMore ? (
                        <ActivityIndicator style={{ paddingVertical: 16 }} color={theme.colors.textSecondary} />
                    ) : null}
                    ListEmptyComponent={renderEmptyState()}
                />
            )}

            <AppBottomSheet
                ref={repoPickerRef}
                snapPoints={['60%', '80%']}
                enableDynamicSizing={false}
            >
                <View style={styles.sheetHeader}>
                    <Text style={[styles.sheetTitle, { color: theme.colors.text }]}>{t('github.switchRepo')}</Text>
                    <View style={{ flex: 1 }} />
                    <Pressable
                        style={[styles.sheetCloseButton, { backgroundColor: sheetFill(theme.colors.surfaceHigh) }]}
                        onPress={() => repoPickerRef.current?.dismiss()}
                    >
                        <Ionicons name="close" size={14} color={theme.colors.text} />
                    </Pressable>
                </View>
                <View style={styles.sheetSearchContainer}>
                    <RepoPickerSearchField
                        initialValue={debouncedRepoSearch}
                        onDebouncedChange={setDebouncedRepoSearch}
                        placeholder={t('github.findRepo')}
                    />
                </View>
                {repos.length > 0 && (
                    <View style={styles.sheetCountRow}>
                        <Text style={[styles.sheetCountText, { color: theme.colors.textSecondary }]}>
                            {reposTotalCount ? `${repos.length} / ${reposTotalCount}` : repos.length} repositories
                        </Text>
                    </View>
                )}
                <Pressable
                    style={[styles.repoItem, selectedRepo === null && { backgroundColor: sheetFill(theme.colors.surfaceHigh) }]}
                    onPress={() => handleSelectRepo(null)}
                >
                    <View style={[styles.repoAvatar, { backgroundColor: sheetFill(theme.colors.surfaceHigh) }]}>
                        <Ionicons name="git-network-outline" size={17} color={theme.colors.text} />
                    </View>
                    <View style={styles.repoItemContent}>
                        <Text style={[styles.repoItemName, { color: theme.colors.text }]}>{t('github.allRepos')}</Text>
                        <Text style={[styles.repoItemMetaText, { color: theme.colors.textSecondary }]}>{t('github.allReposDescription')}</Text>
                    </View>
                    {selectedRepo === null && <Ionicons name="checkmark" size={18} color={theme.colors.repo.stateOpen} />}
                </Pressable>
                <BottomSheetFlatList<RepoInfo>
                    data={repos}
                    keyExtractor={(item: RepoInfo) => item.fullName}
                    renderItem={({ item }: { item: RepoInfo }) => (
                        <RepoPickerRow
                            item={item}
                            isSelected={selectedRepo === item.fullName}
                            onPress={() => handleSelectRepo(item)}
                            theme={theme}
                        />
                    )}
                    onEndReached={reposHasMore ? loadMoreRepos : undefined}
                    onEndReachedThreshold={0.5}
                    ListFooterComponent={reposLoadingMore ? (
                        <ActivityIndicator style={{ paddingVertical: 16 }} color={theme.colors.textSecondary} />
                    ) : null}
                    ListEmptyComponent={
                        <View style={styles.emptyContainer}>
                            <Text style={[styles.emptyText, { color: theme.colors.textSecondary }]}>{t('github.noRepos')}</Text>
                        </View>
                    }
                />
            </AppBottomSheet>
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
    },

    // Editorial headline
    // No set height: the title's line and the swap pill are both 32, so the paddings are the
    // distances to the header above and to the search field below.
    headlineRow: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingTop: Platform.select({ ios: 14, default: 16 }),
        paddingBottom: 16,
        gap: 8,
    },
    headlineLabelGroup: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        flex: 1,
        minWidth: 0,
    },
    headlineTitle: {
        ...Typography.default('semiBold'),
        fontSize: 24,
        letterSpacing: 0,
        lineHeight: 32,
        flexShrink: 1,
        minWidth: 0,
    },
    headlineCount: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        width: 40,
        lineHeight: 20,
    },
    swapPill: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 11,
        paddingVertical: 6,
        borderRadius: 99,
        width: 112,
        height: 32,
        flexShrink: 0,
    },
    swapPillText: {
        ...Typography.default('semiBold'),
        fontSize: 12,
        flex: 1,
        minWidth: 0,
    },
    swapPillBadge: {
        paddingHorizontal: 6,
        paddingVertical: 1,
        borderRadius: 99,
        width: 32,
        height: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    swapPillBadgeText: {
        ...Typography.default(),
        fontSize: 10.5,
    },
    swapPillArrow: {
        fontSize: 14,
        marginLeft: 2,
    },

    // The search field, and beside it the filter, as tall and as round as the field
    searchContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 16,
        paddingBottom: 10,
    },
    searchField: {
        flex: 1,
    },
    scopeFilters: {
        marginTop: -4,
        marginBottom: 2,
    },
    filterButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        maxWidth: '40%',
        height: searchFieldMetrics.height,
        paddingHorizontal: 12,
        borderRadius: searchFieldMetrics.borderRadius,
        backgroundColor: theme.colors.surface,
    },
    filterButtonText: {
        flexShrink: 1,
        ...Typography.default(),
        fontSize: 13,
    },

    // Filter popover
    popoverOverlay: {
        flex: 1,
        justifyContent: 'flex-start',
        paddingTop: 180,
        paddingRight: 16,
        alignItems: 'flex-end',
    },
    filterPopover: {
        borderRadius: 12,
        padding: 6,
        minWidth: 130,
        ...Platform.select({
            ios: {
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 12 },
                shadowOpacity: 0.12,
                shadowRadius: 30,
            },
            android: {
                elevation: 8,
            },
            web: {
                boxShadow: '0 12px 30px rgba(0,0,0,0.12), 0 0 0 1px rgba(0,0,0,0.06)',
            },
        }) as any,
    },
    filterPopoverItem: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        borderRadius: 8,
    },
    filterPopoverText: {
        ...Typography.default(),
        fontSize: 13,
    },

    // List
    listContent: {
        paddingHorizontal: 16,
        flexGrow: 1,
    },
    listHeader: {
        marginHorizontal: -16,
    },
    emptyContainer: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 60,
        gap: 12,
    },
    emptyText: {
        ...Typography.default(),
        fontSize: 14,
    },
    retryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
    },
    retryButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
    },

    // Token expired
    tokenExpiredCard: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 60,
        paddingHorizontal: 32,
        gap: 12,
    },
    tokenExpiredTitle: {
        ...Typography.default('semiBold'),
        fontSize: 16,
        textAlign: 'center',
    },
    tokenExpiredDesc: {
        ...Typography.default(),
        fontSize: 14,
        textAlign: 'center',
    },
    reconnectButton: {
        marginTop: 8,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: 20,
    },
    reconnectButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 14,
    },

    // Repo picker sheet
    sheetHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 8,
    },
    sheetTitle: {
        ...Typography.default('semiBold'),
        fontSize: 17,
    },
    sheetCloseButton: {
        width: 30,
        height: 30,
        borderRadius: 99,
        alignItems: 'center',
        justifyContent: 'center',
    },
    sheetCountRow: {
        paddingHorizontal: 20,
        paddingBottom: 8,
    },
    sheetCountText: {
        fontSize: 13,
    },
    sheetSearchContainer: {
        paddingHorizontal: 16,
        paddingBottom: 10,
    },
    repoItem: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 20,
        paddingVertical: 12,
    },
    repoAvatar: {
        width: 32,
        height: 32,
        borderRadius: 8,
        alignItems: 'center',
        justifyContent: 'center',
    },
    repoAvatarText: {
        ...Typography.default('semiBold'),
        fontSize: 13,
    },
    repoItemContent: {
        flex: 1,
        gap: 2,
    },
    repoItemNameRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    repoItemOwner: {
        ...Typography.default(),
        fontSize: 14,
    },
    repoItemName: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        flexShrink: 1,
    },
    repoItemMeta: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    repoItemLang: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    langDot: {
        width: 7,
        height: 7,
        borderRadius: 99,
    },
    repoItemMetaText: {
        ...Typography.default(),
        fontSize: 12,
    },
}));

const issueStyles = StyleSheet.create((theme) => ({
    // As DooTask's tasks are: inset by half the list's padding, so the pressed and hovered
    // background stays off the screen's edges.
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 10,
        marginHorizontal: -8,
        paddingVertical: 14,
        paddingHorizontal: 8,
        borderRadius: 6,
        overflow: 'hidden',
    },
    highlight: {
        borderRadius: 6,
    },
    // From where the title starts (past the 18 icon and the 10 gap) to the content's edge.
    divider: {
        position: 'absolute',
        left: 8 + 28,
        right: 8,
        bottom: 0,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    icon: {
        width: 18,
        alignItems: 'center',
        marginTop: 2,
    },
    content: {
        flex: 1,
    },
    // As the session list's titles are.
    title: {
        ...Typography.default('medium'),
        fontSize: 16,
        // Set, so the state icon (18, 2 down) stands centred on the first line.
        lineHeight: 22,
        color: theme.colors.sessionList.text,
    },
    meta: {
        ...Typography.default(),
        fontSize: 12,
        marginTop: 4,
    },
    labelsRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 4,
        marginTop: 6,
    },
    labelPill: {
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 12,
    },
    labelText: {
        fontSize: 11,
        ...Typography.default('semiBold'),
    },
}));
