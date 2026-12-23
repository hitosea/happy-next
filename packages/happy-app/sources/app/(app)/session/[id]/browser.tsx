import * as React from 'react';
import { View, ActivityIndicator, Platform, Pressable, ScrollView, TextInput } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import { useLocalSearchParams, useRouter, Stack } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/StyledText';
import { Item } from '@/components/Item';
import { ItemList } from '@/components/ItemList';
import { Typography } from '@/constants/Typography';
import { SearchField } from '@/components/SearchField';
import { machineBash, sessionBash, type DirectoryEntry } from '@/sync/ops';
import { useSession } from '@/sync/storage';
import { useUnistyles, StyleSheet } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { FileIcon } from '@/components/FileIcon';
import { t } from '@/text';
import { loadBrowserLastPath, saveBrowserLastPath } from '@/sync/persistence';
import * as Clipboard from 'expo-clipboard';
import { hapticsLight } from '@/components/haptics';
import { showCopiedToast } from '@/components/Toast';
import { softHeaderOptions, useSoftHeaderInset } from '@/components/navigation/softHeader';
import { HeaderActionButton } from '@/components/NativeMenu';
import { isRunningOnMac } from '@/utils/platform';
import {
    buildSessionFileHref,
    encodeFilePathForRoute,
    isPathInsideDirectory,
    normalizeLocalTargetPath,
} from '@/components/markdown/markdownLinkUtils';
import {
    buildDirectoryBreadcrumbs,
    consumePrefetchedDirectory,
    decodeRoutePathParam,
    getParentDirectoryPath,
    isNotDirectoryError,
    joinDirectoryEntryPath,
    listSessionOrExternalDirectory,
    rememberLocalPathKind,
} from '@/utils/sessionDirectoryNavigation';
import { isFileOutsideSessionWorkspace, resolveFileReadTarget } from '@/utils/sessionFileAccess';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';
import { shellEscape } from '@/utils/shellEscape';

interface SearchResult {
    relativePath: string;
    fileName: string;
    dirPath: string;
}

function formatFileSize(bytes?: number): string {
    if (bytes == null) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function parseGlobalResults(stdout: string): SearchResult[] {
    return stdout.trim().split('\n').filter(Boolean).slice(0, 100).map(line => {
        const relativePath = line.startsWith('./') ? line.substring(2) : line;
        const fileName = relativePath.split('/').pop() || relativePath;
        const dirPath = relativePath.includes('/')
            ? relativePath.substring(0, relativePath.lastIndexOf('/'))
            : '';
        return { relativePath, fileName, dirPath };
    });
}

export default function BrowserScreen() {
    const softHeaderInset = useSoftHeaderInset();
    const useNativeSoftHeader = Platform.OS === 'ios' && !isRunningOnMac();
    const params = useLocalSearchParams<{ id: string; path?: string }>();
    const router = useRouter();
    const sessionId = Array.isArray(params.id) ? params.id[0] : params.id;
    const { theme } = useUnistyles();

    const session = useSession(sessionId);
    const rootPath = session?.metadata?.path ? normalizeLocalTargetPath(session.metadata.path) : '';
    const homeDir = session?.metadata?.homeDir ?? null;
    const workspaceRepos = React.useMemo(() => getWorkspaceRepos(session?.metadata), [session?.metadata]);
    const requestedPath = React.useMemo(() => {
        const decoded = decodeRoutePathParam(params.path);
        return decoded ? normalizeLocalTargetPath(decoded) : '';
    }, [params.path]);
    const startedExternal = React.useMemo(
        () => Boolean(requestedPath) && isFileOutsideSessionWorkspace(requestedPath, rootPath, workspaceRepos),
        [requestedPath, rootPath, workspaceRepos]
    );
    const preferWorkspaceRoot = !startedExternal;

    const [currentPath, setCurrentPath] = React.useState(requestedPath || rootPath);
    const [entries, setEntries] = React.useState<DirectoryEntry[]>([]);
    const [isLoading, setIsLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const hasLoadedOnceRef = React.useRef(false);

    // Search state
    const [searchActive, setSearchActive] = React.useState(false);
    const [searchQuery, setSearchQuery] = React.useState('');
    const [globalResults, setGlobalResults] = React.useState<SearchResult[]>([]);
    const [isSearching, setIsSearching] = React.useState(false);
    const searchInputRef = React.useRef<TextInput>(null);

    const loadDirectory = React.useCallback(async (path: string, silent?: boolean): Promise<boolean> => {
        const normalizedPath = normalizeLocalTargetPath(path);
        if (!silent) setIsLoading(true);
        setError(null);
        try {
            const response = await listSessionOrExternalDirectory(sessionId, normalizedPath);
            if (response.success && response.entries) {
                rememberLocalPathKind(sessionId, normalizedPath, 'directory');
                setEntries(response.entries);
                setCurrentPath(normalizedPath);
                hasLoadedOnceRef.current = true;
                if (preferWorkspaceRoot && rootPath && isPathInsideDirectory(normalizedPath, rootPath)) {
                    saveBrowserLastPath(rootPath, normalizedPath);
                }
                return true;
            } else if (isNotDirectoryError(response.error)) {
                rememberLocalPathKind(sessionId, normalizedPath, 'file');
                router.replace(buildSessionFileHref({
                    sessionId,
                    filePath: normalizedPath,
                }) as any);
                return false;
            } else {
                setError(response.error || t('browser.failedToLoad'));
                return false;
            }
        } catch (e) {
            setError(t('browser.failedToLoad'));
            return false;
        } finally {
            if (!silent) setIsLoading(false);
        }
    }, [sessionId, rootPath, preferWorkspaceRoot, router]);

    React.useEffect(() => {
        let cancelled = false;

        const loadInitialDirectory = async () => {
            if (requestedPath) {
                const prefetched = consumePrefetchedDirectory(sessionId, requestedPath);
                if (prefetched) {
                    setEntries(prefetched);
                    setCurrentPath(requestedPath);
                    setError(null);
                    setIsLoading(false);
                    hasLoadedOnceRef.current = true;
                    if (preferWorkspaceRoot && rootPath && isPathInsideDirectory(requestedPath, rootPath)) {
                        saveBrowserLastPath(rootPath, requestedPath);
                    }
                    return;
                }
                await loadDirectory(requestedPath);
                return;
            }

            if (!rootPath) return;

            const cachedPath = loadBrowserLastPath(rootPath);
            const initialPath = cachedPath && isPathInsideDirectory(cachedPath, rootPath) ? cachedPath : rootPath;
            const ok = await loadDirectory(initialPath);
            if (!ok && !cancelled && initialPath !== rootPath) {
                await loadDirectory(rootPath);
            }
        };

        loadInitialDirectory();

        return () => {
            cancelled = true;
        };
    }, [sessionId, requestedPath, rootPath, preferWorkspaceRoot, loadDirectory]);

    // Refresh silently when screen is focused (after returning from file view)
    useFocusEffect(
        React.useCallback(() => {
            if (hasLoadedOnceRef.current && currentPath) {
                loadDirectory(currentPath, true);
            }
        }, [currentPath, loadDirectory])
    );

    const searchBasePath = preferWorkspaceRoot ? (rootPath || currentPath) : currentPath;
    const searchReadTarget = React.useMemo(
        () => resolveFileReadTarget({
            filePath: searchBasePath,
            session: session ? { accessLevel: session.accessLevel, metadata: session.metadata } : null,
            workspaceRepos,
        }),
        [searchBasePath, session?.accessLevel, session?.metadata, workspaceRepos]
    );

    // Global file search with debounce
    React.useEffect(() => {
        if (!searchQuery || searchQuery.length < 2 || !searchBasePath) {
            setGlobalResults([]);
            setIsSearching(false);
            return;
        }

        setIsSearching(true);
        const timer = setTimeout(async () => {
            try {
                const command = `find . -type f -iname ${shellEscape(`*${searchQuery}*`)} -not -path "*/node_modules/*" -not -path "*/.git/*" 2>/dev/null | head -100`;
                const response = searchReadTarget.isExternal
                    ? (searchReadTarget.machineId
                        ? await machineBash(searchReadTarget.machineId, command, searchBasePath)
                        : { success: false, stdout: '' })
                    : await sessionBash(sessionId, {
                        command,
                        cwd: searchBasePath,
                        timeout: 10000,
                    });
                if (response.success && response.stdout) {
                    setGlobalResults(parseGlobalResults(response.stdout));
                } else {
                    setGlobalResults([]);
                }
            } catch {
                setGlobalResults([]);
            } finally {
                setIsSearching(false);
            }
        }, 300);

        return () => clearTimeout(timer);
    }, [searchQuery, sessionId, searchBasePath, searchReadTarget]);

    const navigateTo = React.useCallback((path: string) => {
        loadDirectory(path);
    }, [loadDirectory]);

    const handleEntryPress = React.useCallback((entry: DirectoryEntry) => {
        const fullPath = joinDirectoryEntryPath(currentPath, entry.name);
        if (entry.type === 'directory') {
            navigateTo(fullPath);
        } else {
            const encodedPath = encodeFilePathForRoute(fullPath);
            router.push(`/session/${sessionId}/file?path=${encodeURIComponent(encodedPath)}`);
        }
    }, [currentPath, navigateTo, router, sessionId]);

    const handleSearchResultPress = React.useCallback((result: SearchResult) => {
        const fullPath = joinDirectoryEntryPath(searchBasePath, result.relativePath);
        const encodedPath = encodeFilePathForRoute(fullPath);
        router.push(`/session/${sessionId}/file?path=${encodeURIComponent(encodedPath)}`);
    }, [searchBasePath, router, sessionId]);

    const parentPath = React.useMemo(() => {
        const parent = getParentDirectoryPath(currentPath);
        if (!parent) return null;
        if (preferWorkspaceRoot && rootPath && !isPathInsideDirectory(parent, rootPath)) {
            return null;
        }
        return parent;
    }, [currentPath, preferWorkspaceRoot, rootPath]);

    const handleNavigateUp = React.useCallback(() => {
        if (!parentPath) return;
        navigateTo(parentPath);
    }, [parentPath, navigateTo]);

    const handleCopyCurrentPath = React.useCallback(async () => {
        if (!currentPath) return;
        try {
            await Clipboard.setStringAsync(currentPath);
            hapticsLight(); showCopiedToast();
        } catch { /* ignore */ }
    }, [currentPath]);

    const toggleSearch = React.useCallback(() => {
        if (searchActive) {
            setSearchActive(false);
            setSearchQuery('');
            setGlobalResults([]);
        } else {
            setSearchActive(true);
            setTimeout(() => searchInputRef.current?.focus(), 100);
        }
    }, [searchActive]);

    // Filter current directory entries by search query
    const filteredEntries = React.useMemo(() => {
        if (!searchQuery) return entries;
        const q = searchQuery.toLowerCase();
        return entries.filter(e => e.name.toLowerCase().includes(q));
    }, [entries, searchQuery]);

    // Breadcrumb segments
    const breadcrumbs = React.useMemo(
        () => buildDirectoryBreadcrumbs({
            currentPath,
            rootPath,
            homeDir,
            preferWorkspaceRoot,
        }),
        [currentPath, rootPath, homeDir, preferWorkspaceRoot]
    );

    const canNavigateUp = parentPath !== null;
    const breadcrumbRef = React.useRef<ScrollView>(null);

    // Auto-scroll breadcrumb to end when path changes
    React.useEffect(() => {
        setTimeout(() => {
            breadcrumbRef.current?.scrollToEnd({ animated: true });
        }, 50);
    }, [currentPath]);

    const fixedHeader = (
        <>
            {/* Search bar */}
            {searchActive && (
                <View style={{
                    padding: 12,
                    paddingTop: 12,
                    borderBottomWidth: Platform.select({ ios: StyleSheet.hairlineWidth, default: 1 }),
                    borderBottomColor: theme.colors.divider,
                    backgroundColor: theme.colors.surfaceHigh,
                }}>
                    {/* On the band's light grey it takes the inputs' fill, not the cards' white */}
                    <SearchField
                        inputRef={searchInputRef}
                        value={searchQuery}
                        onChangeText={setSearchQuery}
                        placeholder={t('browser.searchPlaceholder')}
                        style={{ backgroundColor: theme.colors.input.background }}
                    />
                </View>
            )}

            {/* Breadcrumb navigation - hidden during search */}
            {!searchActive && (
                <Pressable
                    onLongPress={handleCopyCurrentPath}
                    style={{
                        borderBottomWidth: Platform.select({ ios: StyleSheet.hairlineWidth, default: 1 }),
                        borderBottomColor: theme.colors.divider,
                        backgroundColor: theme.colors.surfaceHigh,
                        flexGrow: 0,
                    }}
                >
                    <ScrollView
                        ref={breadcrumbRef}
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        style={{ flexGrow: 0 }}
                        contentContainerStyle={{
                            paddingHorizontal: 16,
                            paddingVertical: 12,
                            alignItems: 'center',
                            minWidth: '100%',
                        }}
                    >
                        {breadcrumbs.map((segment, index) => (
                            <React.Fragment key={segment.path}>
                            {index > 0 && breadcrumbs[index - 1].label !== '/' && (
                                <Text
                                    style={{
                                        fontSize: 14,
                                        color: theme.colors.textSecondary,
                                        opacity: 0.8,
                                        marginHorizontal: 2,
                                        ...Typography.default(),
                                    }}
                                    selectable={Platform.OS === 'web'}
                                >
                                    /
                                </Text>
                            )}
                            <Pressable
                                onPress={() => navigateTo(segment.path)}
                                onLongPress={handleCopyCurrentPath}
                            >
                                <Text
                                    style={{
                                        fontSize: 14,
                                        color: index === breadcrumbs.length - 1
                                            ? theme.colors.text
                                            : theme.colors.textLink,
                                        fontWeight: index === breadcrumbs.length - 1 ? '600' : '400',
                                        ...Typography.default(),
                                    }}
                                    selectable={Platform.OS === 'web'}
                                >
                                    {segment.label}
                                </Text>
                            </Pressable>
                            </React.Fragment>
                        ))}
                    </ScrollView>
                </Pressable>
            )}

        </>
    );

    return (
        <View style={[styles.container, { backgroundColor: theme.colors.surface, paddingTop: useNativeSoftHeader ? 0 : softHeaderInset }]}>
            <Stack.Screen
                options={{
                    ...softHeaderOptions,
                    headerRight: () => (
                        <HeaderActionButton
                            onPress={toggleSearch}
                            style={{ paddingHorizontal: 8, paddingVertical: 4 }}
                        >
                            <Ionicons
                                name={searchActive ? 'close' : 'search'}
                                size={22}
                                color={theme.colors.header.tint}
                            />
                        </HeaderActionButton>
                    ),
                }}
            />

            {!useNativeSoftHeader && fixedHeader}

            {/* Directory listing / Search results */}
            <ItemList
                style={{ flex: 1 }}
                // Opening search starts a fresh list at the top, where the search bar is on iOS.
                key={useNativeSoftHeader && searchActive ? 'search' : 'browse'}
            >
                {/* Under the see-through iOS header the bar scrolls with the list: pinned, it would
                    hide the list behind an opaque band right under the header's soft edge. */}
                {useNativeSoftHeader && fixedHeader}
                {isLoading ? (
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 40 }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : error ? (
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 40, paddingHorizontal: 20 }}>
                        <Ionicons name="alert-circle-outline" size={48} color={theme.colors.textSecondary} />
                        <Text style={{ fontSize: 16, color: theme.colors.textSecondary, textAlign: 'center', marginTop: 16, ...Typography.default() }}>
                            {error}
                        </Text>
                    </View>
                ) : searchActive && searchQuery.length > 0 ? (
                    <>
                        {/* Local filtered results */}
                        {filteredEntries.length > 0 && filteredEntries.map((entry, index) => (
                            <Item
                                key={entry.name}
                                title={entry.name}
                                subtitle={entry.type === 'file' ? formatFileSize(entry.size) : undefined}
                                icon={entry.type === 'directory'
                                    ? <Ionicons name="folder" size={29} color="#007AFF" />
                                    : <FileIcon fileName={entry.name} size={29} />
                                }
                                onPress={() => handleEntryPress(entry)}
                                showDivider={index < filteredEntries.length - 1 || globalResults.length > 0}
                                showChevron={entry.type === 'directory'}
                            />
                        ))}

                        {/* Global search results section */}
                        {searchQuery.length >= 2 && (
                            <>
                                {isSearching ? (
                                    <View style={{ paddingVertical: 20, alignItems: 'center' }}>
                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    </View>
                                ) : globalResults.length > 0 ? (
                                    <>
                                        <View style={{
                                            paddingHorizontal: 16,
                                            paddingTop: 16,
                                            paddingBottom: 8,
                                        }}>
                                            <Text style={{
                                                fontSize: 13,
                                                color: theme.colors.textSecondary,
                                                textTransform: 'uppercase',
                                                letterSpacing: 0.5,
                                                ...Typography.default('semiBold'),
                                            }}>
                                                {t('browser.globalResults')}
                                            </Text>
                                        </View>
                                        {globalResults.map((result, index) => (
                                            <Item
                                                key={result.relativePath}
                                                title={result.fileName}
                                                subtitle={result.dirPath}
                                                icon={<FileIcon fileName={result.fileName} size={29} />}
                                                onPress={() => handleSearchResultPress(result)}
                                                showDivider={index < globalResults.length - 1}
                                            />
                                        ))}
                                    </>
                                ) : null}
                            </>
                        )}

                        {/* No results at all */}
                        {filteredEntries.length === 0 && globalResults.length === 0 && !isSearching && (
                            <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 40 }}>
                                <Ionicons name="search-outline" size={48} color={theme.colors.textSecondary} />
                                <Text style={{ fontSize: 16, color: theme.colors.textSecondary, textAlign: 'center', marginTop: 16, ...Typography.default() }}>
                                    {t('browser.noResults')}
                                </Text>
                            </View>
                        )}
                    </>
                ) : entries.length === 0 ? (
                    <>
                        {canNavigateUp && (
                            <Item
                                title=""
                                icon={<Text style={{ fontSize: 22, color: theme.colors.textSecondary, fontWeight: '800', width: 29, textAlign: 'center' }}>..</Text>}
                                onPress={handleNavigateUp}
                                showDivider={false}
                            />
                        )}
                        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', paddingTop: 40 }}>
                            <Ionicons name="folder-open-outline" size={48} color={theme.colors.textSecondary} />
                            <Text style={{ fontSize: 16, color: theme.colors.textSecondary, textAlign: 'center', marginTop: 16, ...Typography.default() }}>
                                {t('browser.emptyDirectory')}
                            </Text>
                        </View>
                    </>
                ) : (
                    <>
                        {/* Parent directory entry */}
                        {canNavigateUp && (
                            <Item
                                title=""
                                icon={<Text style={{ fontSize: 22, color: theme.colors.textSecondary, fontWeight: '800', width: 29, textAlign: 'center' }}>..</Text>}
                                onPress={handleNavigateUp}
                                showDivider={entries.length > 0}
                            />
                        )}

                        {/* Directory and file entries */}
                        {entries.map((entry, index) => (
                            <Item
                                key={entry.name}
                                title={entry.name}
                                subtitle={entry.type === 'file' ? formatFileSize(entry.size) : undefined}
                                icon={entry.type === 'directory'
                                    ? <Ionicons name="folder" size={29} color="#007AFF" />
                                    : <FileIcon fileName={entry.name} size={29} />
                                }
                                onPress={() => handleEntryPress(entry)}
                                showDivider={index < entries.length - 1}
                                showChevron={entry.type === 'directory'}
                            />
                        ))}
                    </>
                )}
            </ItemList>
        </View>
    );
}

const styles = StyleSheet.create((_theme) => ({
    container: {
        flex: 1,
        maxWidth: layout.maxWidth,
        alignSelf: 'center' as const,
        width: '100%',
    },
}));
