import * as React from 'react';
import { ActivityIndicator, FlatList, Platform, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { getMediaFileInfo, type SharedFile } from 'happy-wire';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { FileIcon } from '@/components/FileIcon';
import { formatFileSize } from '@/components/FileAttachments';
import { ImageViewer } from '@/components/ImageViewer';
import { downloadFile, downloadFileName } from '@/components/FilePreview/downloadFile';
import { useDownloadAndShare } from '@/components/FilePreview/useFileDownload';
import { setPreviewHtml } from '@/components/tools/previewHtmlStore';
import { Modal } from '@/modal';
import { hapticsLight } from '@/components/haptics';
import { peekCachedSharedFile } from '@/sync/sharedFileCache';
import { useSharedImage } from '@/hooks/useSharedImage';
import { useSessionResources } from '@/hooks/useSessionResources';
import { SharedAudioCard, SharedVideoCard } from '@/components/sharedFiles/SharedMedia';
import { useSession } from '@/sync/storage';
import { loadSharedImage, sharedFileCacheKey, sharedFileRpc, type SharedFileRef } from '@/sync/sharedFiles';
import { requestSessionMessageJump } from '@/sync/sessionMessageJump';
import type { SessionResource, SessionResourceKind } from '@/sync/sessionResources';
import { SESSION_RESOURCE_KINDS as TABS, sessionResourceKindLabel as tabLabel } from '@/components/sessionResourceLabels';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { t } from '@/text';

type ImageResource = Extract<SessionResource, { kind: 'image' | 'read' }>;
type Row =
    | { type: 'header'; key: string; title: string }
    | { type: 'cells'; key: string; items: ImageResource[] }
    | { type: 'item'; key: string; item: SessionResource };

const GAP = 2;
const PADDING = 16;

function dayTitle(timestamp: number): string {
    const date = new Date(timestamp);
    const today = new Date();
    const startOfDay = (value: Date) => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
    const days = Math.round((startOfDay(today) - startOfDay(date)) / 86_400_000);
    if (days === 0) return t('sessionResources.today');
    if (days === 1) return t('sessionResources.yesterday');
    return date.toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        ...(date.getFullYear() === today.getFullYear() ? {} : { year: 'numeric' }),
    });
}

function timeText(timestamp: number): string {
    const date = new Date(timestamp);
    return `${dayTitle(timestamp)} ${date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
}

/** Grid rows under a header per day, newest first. */
function gridRows(items: ImageResource[], columns: number): Row[] {
    const rows: Row[] = [];
    let day: string | null = null;
    let cells: ImageResource[] = [];
    const flush = () => {
        if (cells.length > 0) rows.push({ type: 'cells', key: `cells:${cells[0].key}`, items: cells });
        cells = [];
    };
    for (const item of items) {
        const title = dayTitle(item.createdAt);
        if (title !== day) {
            flush();
            day = title;
            rows.push({ type: 'header', key: `day:${item.key}`, title });
        }
        cells.push(item);
        if (cells.length === columns) flush();
    }
    flush();
    return rows;
}

/** What a picture is fetched by, and in which size the grid shows it. */
function imageRef(resource: ImageResource): { ref: SharedFileRef; thumbnail: boolean } | null {
    if (resource.kind === 'read') return { ref: { callId: resource.callId }, thumbnail: true };
    if (resource.source.type !== 'shared') return null;
    const { file } = resource.source;
    return { ref: { path: file.path, version: file.version }, thumbnail: !!file.thumbnail };
}

function imageName(resource: ImageResource): string {
    if (resource.kind === 'read') return resource.path.split(/[\\/]/).pop() || resource.path;
    return resource.source.type === 'shared' ? resource.source.file.name : t('sessionResources.images');
}

const GridImage = React.memo(function GridImage(props: { sessionId: string; resource: ImageResource; size: number; onPress: () => void; onLongPress: () => void }) {
    const { theme } = useUnistyles();
    const { resource, size } = props;
    const source = React.useMemo(() => imageRef(resource), [resource]);
    const image = useSharedImage(props.sessionId, source?.ref ?? null, source?.thumbnail ? 'thumbnail' : 'original');
    const uri = resource.kind === 'image' && resource.source.type === 'uploaded' ? resource.source.image.url : image.uri;
    return (
        <Pressable
            onPress={props.onPress}
            onLongPress={props.onLongPress}
            accessibilityRole="imagebutton"
            accessibilityLabel={imageName(resource)}
            style={[styles.cell, { width: size, height: resource.kind === 'read' ? undefined : size }]}
        >
            <View style={[styles.cellImage, { width: size, height: resource.kind === 'read' ? size * 0.75 : size }]}>
                {uri ? (
                    <Image source={{ uri }} style={{ width: '100%', height: '100%' }} contentFit="cover" transition={150} />
                ) : image.failure ? (
                    <Ionicons name="image-outline" size={24} color={theme.colors.textSecondary} />
                ) : (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                )}
            </View>
            {resource.kind === 'read' && <ReadPath path={resource.path} sessionId={props.sessionId} />}
        </Pressable>
    );
});

function ReadPath(props: { sessionId: string; path: string }) {
    const homeDir = useSession(props.sessionId)?.metadata?.homeDir;
    return <Text style={styles.readPath} numberOfLines={2}>{formatPathRelativeToHome(props.path, homeDir)}</Text>;
}

const SharedFileRow = React.memo(function SharedFileRow(props: { sessionId: string; file: SharedFile; subtitle: string; onLongPress: () => void }) {
    const { theme } = useUnistyles();
    const { sessionId, file } = props;
    const download = React.useCallback((signal: AbortSignal, sink: Parameters<typeof downloadFile>[3], onProgress: Parameters<typeof downloadFile>[4]) =>
        downloadFile({ sessionId, path: file.path, variant: 'original' as const }, sharedFileRpc(sessionId), signal, sink, onProgress),
    [sessionId, file.path]);
    const { start, progress } = useDownloadAndShare(`${sessionId}\0${file.path}\0${file.version}`, download);
    const subtitle = progress
        ? progress.total ? `${Math.floor((progress.received / progress.total) * 100)}%` : t('files.preview.loading')
        : `${formatFileSize(file.size)} · ${props.subtitle}`;
    return (
        <Pressable style={styles.row} onPress={start} onLongPress={props.onLongPress} disabled={!!progress} accessibilityRole="button" accessibilityLabel={t('sharedFiles.save', { name: file.name })}>
            <View style={styles.rowIcon}><FileIcon fileName={file.name} size={28} attachment /></View>
            <View style={styles.rowText}>
                <Text style={styles.rowTitle} numberOfLines={1}>{file.name}</Text>
                <Text style={styles.rowSubtitle} numberOfLines={1}>{subtitle}</Text>
            </View>
            {progress
                ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                : <Ionicons name="download-outline" size={18} color={theme.colors.textSecondary} />}
        </Pressable>
    );
});

function encodeFilePath(path: string): string {
    return btoa(new TextEncoder().encode(path).reduce((s, b) => s + String.fromCharCode(b), ''));
}

/** Hands a picture to the share sheet under its own name — a cached copy is named by its key. */
async function shareImage(uri: string, name: string) {
    if (Platform.OS === 'web') {
        window.open(uri, '_blank');
        return;
    }
    const directory = new Directory(Paths.cache, `share-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    try {
        if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing unavailable');
        directory.create();
        const target = new File(directory, downloadFileName(name));
        if (uri.startsWith('http')) await File.downloadFileAsync(uri, target);
        else new File(uri).copy(target);
        await Sharing.shareAsync(target.uri, { dialogTitle: name });
    } catch (error) {
        console.warn('Failed to share image:', error);
        Modal.alert(t('common.error'), t('files.preview.downloadFailed'));
    } finally {
        try { if (directory.exists) directory.delete(); } catch { /* Temporary cache is safe to remove later. */ }
    }
}

/**
 * The originals behind a viewer's pages, fetched as the user reaches each one (and its neighbours).
 * A fetch that fails is tried again while the viewer stays open, the thumbnail standing in meanwhile.
 */
function useViewerOriginals(sessionId: string, items: ImageResource[] | null, index: number) {
    const [originals, setOriginals] = React.useState<Record<string, string>>({});
    React.useEffect(() => {
        if (!items) return;
        let cancelled = false;
        const timers: ReturnType<typeof setTimeout>[] = [];
        for (const item of items.slice(Math.max(0, index - 1), index + 2)) {
            const source = imageRef(item);
            if (!source || originals[item.key]) continue;
            const load = (delay: number) => {
                loadSharedImage(sessionId, source.ref, 'original')
                    .then((uri) => { if (!cancelled) setOriginals((current) => ({ ...current, [item.key]: uri })); })
                    .catch(() => { if (!cancelled) timers.push(setTimeout(() => load(Math.min(delay * 2, 30_000)), delay)); });
            };
            load(1000);
        }
        return () => {
            cancelled = true;
            timers.forEach(clearTimeout);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `originals` only gates what is already loaded
    }, [sessionId, items, index]);
    return originals;
}

/** What the viewer shows before the original arrives: the uploaded picture, or the grid's copy. */
function standInUri(sessionId: string, item: ImageResource): string | null {
    if (item.kind === 'image' && item.source.type === 'uploaded') return item.source.image.url;
    const source = imageRef(item);
    return source ? peekCachedSharedFile(sharedFileCacheKey(sessionId, source.ref, source.thumbnail ? 'thumbnail' : 'original')) : null;
}

const SessionResourcesScreen = React.memo(function SessionResourcesScreen() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { id } = useLocalSearchParams<{ id: string }>();
    const sessionId = id!;
    const { resources, loading, partial } = useSessionResources(sessionId);
    const { width: windowWidth } = useWindowDimensions();
    const width = Math.min(windowWidth, layout.maxWidth);

    const byKind = React.useMemo(() => {
        const groups: Record<SessionResourceKind, SessionResource[]> = { image: [], file: [], preview: [], read: [] };
        for (const resource of resources) groups[resource.kind].push(resource);
        return groups;
    }, [resources]);
    const tabs = TABS.filter((kind) => byKind[kind].length > 0);
    const [selected, setSelected] = React.useState<SessionResourceKind>('image');
    const tab = tabs.includes(selected) ? selected : tabs[0] ?? 'image';

    // The viewer keeps the list it opened on, so pages do not shift as the scan finds more
    const [viewer, setViewer] = React.useState<{ items: ImageResource[]; index: number } | null>(null);
    const [viewerIndex, setViewerIndex] = React.useState(0);
    const originals = useViewerOriginals(sessionId, viewer?.items ?? null, viewerIndex);

    const locate = React.useCallback((resource: SessionResource) => {
        setViewer(null);
        requestSessionMessageJump(sessionId, { id: resource.messageId, seq: resource.seq, localId: resource.localId });
        router.dismissTo(`/session/${sessionId}`);
    }, [router, sessionId]);
    const locateFromList = React.useCallback((resource: SessionResource) => {
        hapticsLight();
        locate(resource);
    }, [locate]);

    const columns = tab === 'read' ? 2 : 3;
    const cellSize = Math.floor((width - (tab === 'read' ? PADDING * 2 + 12 : GAP * (columns - 1))) / columns);
    const rows = React.useMemo<Row[]>(() => {
        if (tab === 'image' || tab === 'read') return gridRows(byKind[tab] as ImageResource[], columns);
        return byKind[tab].map((item) => ({ type: 'item' as const, key: item.key, item }));
    }, [tab, byKind, columns]);

    const openViewer = React.useCallback((item: ImageResource) => {
        const items = byKind[item.kind] as ImageResource[];
        const index = Math.max(0, items.findIndex((candidate) => candidate.key === item.key));
        setViewerIndex(index);
        setViewer({ items, index });
    }, [byKind]);

    const renderItem = ({ item: row }: { item: Row }) => {
        if (row.type === 'header') return <Text style={styles.dayHeader}>{row.title}</Text>;
        if (row.type === 'cells') {
            return (
                <View style={[styles.cellRow, tab === 'read' && styles.readRow]}>
                    {row.items.map((item) => (
                        <GridImage
                            key={item.key}
                            sessionId={sessionId}
                            resource={item}
                            size={cellSize}
                            onPress={() => openViewer(item)}
                            onLongPress={() => locateFromList(item)}
                        />
                    ))}
                </View>
            );
        }
        const { item } = row;
        if (item.kind === 'file' && item.source.type === 'shared') {
            const { file } = item.source;
            const media = getMediaFileInfo(file.name, file.mimeType);
            if (media?.kind === 'audio') {
                return (
                    <SharedAudioCard
                        variant="row"
                        sessionId={sessionId}
                        file={file}
                        subtitle={timeText(item.createdAt)}
                        onLongPress={() => locateFromList(item)}
                    />
                );
            }
            if (media?.kind === 'video') {
                return (
                    <SharedVideoCard
                        variant="row"
                        sessionId={sessionId}
                        file={file}
                        subtitle={timeText(item.createdAt)}
                        onLongPress={() => locateFromList(item)}
                    />
                );
            }
            return <SharedFileRow sessionId={sessionId} file={file} subtitle={timeText(item.createdAt)} onLongPress={() => locateFromList(item)} />;
        }
        if (item.kind === 'file' && item.source.type === 'attachment') {
            const { attachment } = item.source;
            return (
                <Pressable
                    style={styles.row}
                    onPress={() => router.push(`/session/${sessionId}/file?path=${encodeURIComponent(encodeFilePath(attachment.path))}`)}
                    onLongPress={() => locateFromList(item)}
                    accessibilityRole="button"
                >
                    <View style={styles.rowIcon}><FileIcon fileName={attachment.name} size={28} attachment /></View>
                    <View style={styles.rowText}>
                        <Text style={styles.rowTitle} numberOfLines={1}>{attachment.name}</Text>
                        <Text style={styles.rowSubtitle} numberOfLines={1}>{`${formatFileSize(attachment.size)} · ${timeText(item.createdAt)}`}</Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            );
        }
        if (item.kind === 'preview') {
            return (
                <Pressable
                    style={styles.row}
                    onPress={() => {
                        setPreviewHtml(item.html, item.title);
                        router.push(`/session/${sessionId}/preview`);
                    }}
                    onLongPress={() => locateFromList(item)}
                    accessibilityRole="button"
                >
                    <View style={styles.rowIcon}><Ionicons name="globe-outline" size={24} color={theme.colors.textLink} /></View>
                    <View style={styles.rowText}>
                        <Text style={styles.rowTitle} numberOfLines={1}>{item.title || t('sessionResources.untitledPage')}</Text>
                        <Text style={styles.rowSubtitle} numberOfLines={1}>{timeText(item.createdAt)}</Text>
                    </View>
                    <Ionicons name="chevron-forward" size={18} color={theme.colors.textSecondary} />
                </Pressable>
            );
        }
        return null;
    };

    const viewerImages = React.useMemo(() => (viewer?.items ?? []).map((item) => ({
        uri: originals[item.key] ?? standInUri(sessionId, item) ?? null,
    })), [viewer, originals, sessionId]);

    const footer = (index: number) => {
        const item = viewer?.items[index];
        if (!item) return null;
        const uri = viewerImages[index]?.uri;
        return (
            <View style={styles.viewerFooter}>
                <Text style={styles.viewerCounter}>{`${index + 1} / ${viewer!.items.length}`}</Text>
                <View style={styles.viewerActions}>
                    <Pressable style={styles.viewerButton} onPress={() => locate(item)} accessibilityRole="button">
                        <Ionicons name="chatbubble-ellipses-outline" size={18} color="#fff" />
                        <Text style={styles.viewerButtonText}>{t('sessionResources.locate')}</Text>
                    </Pressable>
                    <Pressable style={styles.viewerButton} disabled={!uri} onPress={() => uri && shareImage(uri, imageName(item))} accessibilityRole="button">
                        <Ionicons name="share-outline" size={18} color={uri ? '#fff' : 'rgba(255,255,255,0.4)'} />
                        <Text style={[styles.viewerButtonText, !uri && { opacity: 0.4 }]}>{t('sessionResources.share')}</Text>
                    </Pressable>
                </View>
            </View>
        );
    };

    return (
        <View style={styles.container}>
            <FlatList
                data={rows}
                keyExtractor={(row) => row.key}
                renderItem={renderItem}
                style={styles.list}
                // The glass header floats over the page; the list (tabs included) scrolls under it
                contentInsetAdjustmentBehavior="automatic"
                ListHeaderComponent={tabs.length > 1 ? (
                    <View style={styles.tabs}>
                        {tabs.map((kind) => (
                            <Pressable
                                key={kind}
                                style={[styles.tab, kind === tab && styles.tabSelected]}
                                onPress={() => setSelected(kind)}
                                accessibilityRole="tab"
                                accessibilityState={{ selected: kind === tab }}
                            >
                                <Text style={[styles.tabText, kind === tab && styles.tabTextSelected]} numberOfLines={1}>
                                    {`${tabLabel(kind)} ${byKind[kind].length}`}
                                </Text>
                            </Pressable>
                        ))}
                    </View>
                ) : null}
                contentContainerStyle={[styles.content, { maxWidth: layout.maxWidth }]}
                ListEmptyComponent={loading ? null : (
                    <View style={styles.empty}>
                        <Ionicons name="folder-open-outline" size={40} color={theme.colors.textSecondary} />
                        <Text style={styles.emptyText}>{t('sessionResources.empty')}</Text>
                    </View>
                )}
                ListFooterComponent={loading ? (
                    <View style={styles.status}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        <Text style={styles.statusText}>{t('sessionResources.loading')}</Text>
                    </View>
                ) : partial ? (
                    <Text style={[styles.statusText, styles.status]}>{t('sessionResources.partial')}</Text>
                ) : null}
            />
            {viewer && (
                <ImageViewer
                    images={viewerImages}
                    visible
                    initialIndex={viewer.index}
                    onClose={() => setViewer(null)}
                    onIndexChange={setViewerIndex}
                    footer={footer}
                />
            )}
        </View>
    );
});

export default SessionResourcesScreen;

const styles = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    list: {
        flex: 1,
    },
    tabs: {
        flexDirection: 'row',
        gap: 4,
        marginHorizontal: PADDING,
        marginTop: 8,
        marginBottom: 4,
        padding: 3,
        borderRadius: 9,
        backgroundColor: theme.colors.surfaceHighest,
    },
    tab: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 6,
        borderRadius: 7,
    },
    tabSelected: {
        backgroundColor: theme.colors.surface,
    },
    tabText: {
        ...Typography.default(),
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    tabTextSelected: {
        ...Typography.default('semiBold'),
        color: theme.colors.text,
    },
    content: {
        width: '100%',
        alignSelf: 'center',
        paddingBottom: 32,
    },
    dayHeader: {
        ...Typography.default('semiBold'),
        fontSize: 13,
        color: theme.colors.textSecondary,
        paddingHorizontal: PADDING,
        paddingTop: 16,
        paddingBottom: 8,
    },
    cellRow: {
        flexDirection: 'row',
        gap: GAP,
        marginBottom: GAP,
    },
    readRow: {
        gap: 12,
        paddingHorizontal: PADDING,
        marginBottom: 12,
    },
    cell: {
        overflow: 'hidden',
    },
    cellImage: {
        alignItems: 'center',
        justifyContent: 'center',
        overflow: 'hidden',
        backgroundColor: theme.colors.surfaceHighest,
    },
    readPath: {
        ...Typography.mono(),
        fontSize: 11,
        lineHeight: 15,
        marginTop: 6,
        color: theme.colors.textSecondary,
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: PADDING,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowIcon: {
        width: 32,
        alignItems: 'center',
    },
    rowText: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    rowTitle: {
        ...Typography.default('semiBold'),
        fontSize: 15,
        color: theme.colors.text,
    },
    rowSubtitle: {
        ...Typography.default(),
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
    empty: {
        alignItems: 'center',
        gap: 12,
        paddingTop: 96,
        paddingHorizontal: 32,
    },
    emptyText: {
        ...Typography.default(),
        fontSize: 14,
        textAlign: 'center',
        color: theme.colors.textSecondary,
    },
    status: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 20,
        paddingHorizontal: 32,
    },
    statusText: {
        ...Typography.default(),
        fontSize: 12,
        textAlign: 'center',
        color: theme.colors.textSecondary,
    },
    viewerFooter: {
        alignItems: 'center',
        gap: 12,
    },
    viewerCounter: {
        ...Typography.default(),
        fontSize: 13,
        color: 'rgba(255,255,255,0.7)',
    },
    viewerActions: {
        flexDirection: 'row',
        gap: 12,
    },
    viewerButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        backgroundColor: 'rgba(255,255,255,0.16)',
    },
    viewerButtonText: {
        ...Typography.default('semiBold'),
        fontSize: 14,
        color: '#fff',
    },
}));
