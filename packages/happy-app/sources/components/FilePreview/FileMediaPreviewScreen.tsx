import * as React from 'react';
import {
    ActivityIndicator,
    Platform,
    Pressable,
    ScrollView,
    StyleSheet,
    useWindowDimensions,
    View,
} from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { MediaFileInfo } from 'happy-wire';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { FileIcon } from '@/components/FileIcon';
import { ChatHeaderTitle } from '@/components/ChatHeaderTitle';
import { getNativeHeaderTitleWidth } from '@/utils/nativeHeaderTitleWidth';
import { layout } from '@/components/layout';
import { ActionMenuModal } from '@/components/ActionMenuModal';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useSession } from '@/sync/storage';
import {
    sessionBash,
    sessionOpenFileDownload,
    sessionReadFileDownloadChunk,
    sessionCloseFileDownload,
    machineOpenFileDownload,
    machineReadFileDownloadChunk,
    machineCloseFileDownload,
} from '@/sync/ops';
import { getWorkspaceRepos } from '@/utils/workspaceRepos';
import { formatDisplayFilePath, resolveFileReadTarget } from '@/utils/sessionFileAccess';
import { shellEscape } from '@/utils/shellEscape';
import { showCopiedToast } from '@/components/Toast';
import { hapticsLight } from '@/components/haptics';
import { buildFileMenuItems, canMutateFile } from '@/utils/fileMenu';
import { headerMenuOptions } from '@/components/navigation/headerMenu';
import { MediaVideoPlayer } from '@/components/sharedFiles/MediaVideoPlayer';
import { MediaAudioPlayer } from '@/components/sharedFiles/MediaAudioPlayer';
import { stopSharedAudioPlayback } from '@/components/sharedFiles/sharedAudioPlayback';
import { FilePreviewLoadError } from './loadFilePreview';
import type { DownloadProgress } from './downloadFile';
import { loadFileMedia, type LoadedFileMedia } from './loadFileMedia';
import { fileRouteNotice } from './fileNotice';
import { useFileDownload } from './useFileDownload';
import { FileDownloadProgress } from './FileDownloadProgress';

type LoadError = 'load' | 'too_large' | 'denied' | 'expired';

function loadErrorText(error: LoadError): string {
    if (error === 'too_large') return t('files.preview.downloadTooLarge');
    if (error === 'denied') return t('files.preview.denied');
    if (error === 'expired') return t('files.preview.expired');
    return t('sharedFiles.loadFailed');
}

const noop = () => {};

export function FileMediaPreviewScreen({
    filePath,
    media,
}: {
    filePath: string;
    media: MediaFileInfo;
}) {
    const params = useLocalSearchParams<{
        id: string;
        ref?: string;
        staged?: string;
        view?: string;
        note?: string;
    }>();
    const { id: sessionId, ref, staged, view } = params;
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const { width: screenWidth } = useWindowDimensions();
    const router = useRouter();
    const session = useSession(sessionId);
    const sessionPath = session?.metadata?.path || '';
    const workspaceRepos = getWorkspaceRepos(session?.metadata);
    const readTarget = resolveFileReadTarget({ filePath, session, workspaceRepos });
    const isExternalFile = readTarget.isExternal;
    const externalMachineId = readTarget.machineId;
    const repoPath =
        workspaceRepos
            .filter((repo) => filePath.startsWith(`${repo.path}/`))
            .sort((a, b) => b.path.length - a.path.length)[0]?.path ||
        sessionPath;
    const effectiveRepoPath = externalMachineId ? readTarget.machineRootPath : repoPath;
    const effectiveVersion = isExternalFile
        ? 'worktree'
        : ref
          ? 'commit'
          : staged === '1'
            ? 'index'
            : 'worktree';
    const effectiveRevision = isExternalFile ? undefined : ref;
    const fileName = filePath.split(/[\\/]/).pop() || filePath;
    const relativePath = filePath.startsWith(`${repoPath}/`)
        ? filePath.slice(repoPath.length + 1)
        : filePath;
    const compare = isExternalFile ? false : view === 'diff' || !!ref || staged === '1';

    const [loaded, setLoaded] = React.useState<LoadedFileMedia | null>(null);
    const [progress, setProgress] = React.useState<DownloadProgress | null>(null);
    const [loadError, setLoadError] = React.useState<LoadError | null>(null);
    const [playError, setPlayError] = React.useState(false);
    const [attempt, setAttempt] = React.useState(0);
    const [menuVisible, setMenuVisible] = React.useState(false);

    const download = useFileDownload(
        sessionId,
        {
            path: filePath,
            repoPath: effectiveRepoPath,
            version: effectiveVersion,
            revision: effectiveRevision,
            compare,
        },
        undefined,
        externalMachineId,
    );

    React.useEffect(() => {
        stopSharedAudioPlayback();
    }, []);

    React.useEffect(() => {
        const controller = new AbortController();
        let activeCleanup: (() => void) | null = null;
        setLoaded(null);
        setLoadError(null);
        setPlayError(false);
        setProgress({ received: 0, total: null });

        void loadFileMedia(
            {
                path: filePath,
                repoPath: effectiveRepoPath,
                version: effectiveVersion,
                revision: effectiveRevision,
                compare,
            },
            externalMachineId
                ? {
                      open: (request) => machineOpenFileDownload(externalMachineId, request),
                      chunk: (token, offset) => machineReadFileDownloadChunk(externalMachineId, token, offset),
                      close: (token) => machineCloseFileDownload(externalMachineId, token),
                  }
                : {
                      open: (request) => sessionOpenFileDownload(sessionId, request),
                      chunk: (token, offset) => sessionReadFileDownloadChunk(sessionId, token, offset),
                      close: (token) => sessionCloseFileDownload(sessionId, token),
                  },
            fileName,
            media.mimeType,
            controller.signal,
            (value) => {
                if (!controller.signal.aborted) setProgress(value);
            },
        )
            .then((result) => {
                if (controller.signal.aborted) {
                    result.cleanup();
                    return;
                }
                activeCleanup = result.cleanup;
                setProgress(null);
                setLoaded(result);
            })
            .catch((cause: unknown) => {
                if (controller.signal.aborted) return;
                setProgress(null);
                const code = cause instanceof FilePreviewLoadError ? cause.code : null;
                setLoadError(
                    code === 'too_large'
                        ? 'too_large'
                        : code === 'denied'
                          ? 'denied'
                          : code === 'expired'
                            ? 'expired'
                            : 'load',
                );
            });

        return () => {
            controller.abort();
            activeCleanup?.();
            activeCleanup = null;
        };
    }, [
        sessionId,
        externalMachineId,
        filePath,
        fileName,
        media.mimeType,
        effectiveRepoPath,
        effectiveVersion,
        effectiveRevision,
        compare,
        attempt,
    ]);

    const handlePlaybackError = React.useCallback(() => {
        setPlayError(true);
    }, []);

    const retry = React.useCallback(() => {
        setPlayError(false);
        setLoadError(null);
        setAttempt((value) => value + 1);
    }, []);

    const canModify = canMutateFile(
        session,
        effectiveVersion,
        !!loaded && loaded.metadata.version === 'worktree' && !loaded.metadata.deleted,
        isExternalFile,
    );

    const menuItems = buildFileMenuItems({
        copyRelativePath: {
            label: t('files.copyRelativePath'),
            onPress: async () => {
                await Clipboard.setStringAsync(relativePath);
                hapticsLight();
                showCopiedToast();
            },
        },
        copyFileName: {
            label: t('files.copyFileName'),
            onPress: async () => {
                await Clipboard.setStringAsync(fileName);
                hapticsLight();
                showCopiedToast();
            },
        },
        history: !isExternalFile && !ref && repoPath
            ? {
                  label: t('files.fileHistory'),
                  onPress: () =>
                      router.push(
                          `/session/${sessionId}/commits?file=${encodeURIComponent(relativePath)}`,
                      ),
              }
            : undefined,
        download: {
            label: t('files.preview.download'),
            onPress: download.start,
            disabled: download.downloading,
        },
        reload: {
            label: loadError || playError ? t('files.preview.retry') : t('files.preview.reload'),
            onPress: retry,
        },
        delete: canModify
            ? {
                  label: t('files.deleteFile'),
                  destructive: true,
                  onPress: async () => {
                      if (
                          !(await Modal.confirm(
                              t('files.deleteFile'),
                              t('files.deleteFileConfirm', { fileName }),
                              { destructive: true },
                          ))
                      ) {
                          return;
                      }
                      const response = await sessionBash(sessionId, {
                          command: `rm -- ${shellEscape(filePath)}`,
                          cwd: repoPath,
                          timeout: 5000,
                      });
                      if (response.success) router.back();
                      else Modal.alert(t('common.error'), t('files.deleteFileFailed'));
                  },
              }
            : undefined,
    });

    const version = loaded?.metadata.version;
    const versionLabel =
        version === 'commit'
            ? `${t('files.preview.commit')} ${loaded?.metadata.revision?.slice(0, 8) || ''}`
            : version === 'index'
              ? t('files.preview.index')
              : null;
    const assumedNotice = fileRouteNotice({
        note: params.note,
        ref,
        staged: staged === '1',
    });
    const loadedNotice =
        [
            loaded?.metadata.deleted
                ? [t('files.preview.deleted'), versionLabel].filter(Boolean).join(' · ')
                : versionLabel,
            loaded?.metadata.changed ? t('files.preview.changed') : null,
        ]
            .filter(Boolean)
            .join(' · ') || null;
    const notice = loaded ? loadedNotice : assumedNotice;
    const headerTitleWidth = getNativeHeaderTitleWidth({
        screenWidth,
        rightActionCount: 1,
    });
    const headerTitle = React.useCallback(
        () => (
            <ChatHeaderTitle
                title={t('common.fileViewer')}
                subtitle={notice ?? undefined}
                width={headerTitleWidth}
            />
        ),
        [notice, headerTitleWidth],
    );

    const loadPercent =
        progress?.total && progress.total > 0
            ? Math.min(100, Math.floor((progress.received / progress.total) * 100))
            : null;

    let body: React.ReactNode;
    if (loadError) {
        body = (
            <View style={styles.center}>
                <Ionicons name="alert-circle-outline" size={42} color="rgba(255,255,255,0.75)" />
                <Text style={styles.errorTitle}>{loadErrorText(loadError)}</Text>
                <Pressable style={styles.actionButton} onPress={retry} accessibilityRole="button">
                    <Ionicons name="refresh-outline" size={18} color="#fff" />
                    <Text style={styles.actionText}>{t('files.preview.retry')}</Text>
                </Pressable>
            </View>
        );
    } else if (playError) {
        body = (
            <View style={styles.center}>
                <Ionicons name="alert-circle-outline" size={42} color="rgba(255,255,255,0.75)" />
                <Text style={styles.errorTitle}>{t('sharedFiles.playbackFailed')}</Text>
                <Pressable style={styles.actionButton} onPress={retry} accessibilityRole="button">
                    <Ionicons name="refresh-outline" size={18} color="#fff" />
                    <Text style={styles.actionText}>{t('files.preview.retry')}</Text>
                </Pressable>
            </View>
        );
    } else if (!loaded) {
        body = (
            <View style={styles.center}>
                <ActivityIndicator color="#fff" />
                <Text style={styles.loadingTitle} numberOfLines={2}>
                    {fileName}
                </Text>
                <Text style={styles.loadingSubtitle}>
                    {loadPercent === null
                        ? t('sharedFiles.loading')
                        : `${t('sharedFiles.loading')} ${loadPercent}%`}
                </Text>
                <View style={styles.progressTrack}>
                    <View style={[styles.progressFill, { width: `${loadPercent ?? 0}%` }]} />
                </View>
            </View>
        );
    } else if (media.kind === 'audio') {
        body = (
            <MediaAudioPlayer
                uri={loaded.uri}
                fileName={fileName}
                attempt={attempt}
                onError={handlePlaybackError}
            />
        );
    } else {
        body = (
            <MediaVideoPlayer
                uri={loaded.uri}
                attempt={attempt}
                onError={handlePlaybackError}
                onTap={noop}
                onPlaybackState={noop}
            />
        );
    }

    return (
        <View
            style={{
                flex: 1,
                maxWidth: layout.maxWidth,
                alignSelf: 'center',
                width: '100%',
                backgroundColor: theme.colors.surface,
            }}
        >
            <Stack.Screen
                options={{
                    headerTitle,
                    headerRight: () => (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('files.file')}
                            onPress={() => setMenuVisible(true)}
                            style={{
                                width: 36,
                                height: 36,
                                alignItems: 'center',
                                justifyContent: 'center',
                            }}
                        >
                            <Ionicons name="ellipsis-horizontal" size={20} color={theme.colors.header.tint} />
                        </Pressable>
                    ),
                    ...headerMenuOptions(menuItems),
                }}
            />
            <ActionMenuModal
                visible={menuVisible}
                items={menuItems}
                onClose={() => setMenuVisible(false)}
            />
            <FileDownloadProgress progress={download.progress} onCancel={download.cancel} />
            <View
                style={{
                    paddingTop: 8,
                    paddingBottom: 10,
                    flexDirection: 'row',
                    alignItems: 'center',
                    borderBottomWidth: Platform.select({
                        ios: StyleSheet.hairlineWidth,
                        default: 1,
                    }),
                    borderBottomColor: theme.colors.divider,
                }}
            >
                <View style={{ paddingLeft: 16 }}>
                    <FileIcon
                        fileName={loaded?.metadata.path || fileName}
                        size={16}
                    />
                </View>
                <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={false}
                    style={{ flex: 1 }}
                    contentContainerStyle={{
                        paddingLeft: 6,
                        paddingRight: 16,
                        alignItems: 'center',
                    }}
                >
                    <Pressable
                        onLongPress={async () => {
                            try {
                                await Clipboard.setStringAsync(
                                    isExternalFile ? filePath : relativePath,
                                );
                                hapticsLight();
                                showCopiedToast();
                            } catch {
                                /* ignore */
                            }
                        }}
                    >
                        <Text
                            selectable={Platform.OS === 'web'}
                            style={{
                                color: theme.colors.textSecondary,
                                fontSize: 13,
                            }}
                            numberOfLines={1}
                        >
                            {isExternalFile
                                ? formatDisplayFilePath(
                                      filePath,
                                      session?.metadata?.homeDir,
                                  )
                                : loaded?.metadata.path || relativePath}
                        </Text>
                    </Pressable>
                </ScrollView>
            </View>
            <View style={[styles.viewport, { paddingBottom: insets.bottom }]}>
                {body}
            </View>
        </View>
    );
}

const styles = StyleSheet.create({
    viewport: {
        flex: 1,
        backgroundColor: '#000',
    },
    center: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        padding: 32,
        gap: 14,
    },
    loadingTitle: {
        color: '#fff',
        fontSize: 15,
        fontWeight: '600',
        textAlign: 'center',
    },
    loadingSubtitle: {
        color: 'rgba(255,255,255,0.7)',
        fontSize: 13,
    },
    progressTrack: {
        width: '100%',
        maxWidth: 280,
        height: 3,
        borderRadius: 2,
        backgroundColor: 'rgba(255,255,255,0.2)',
        overflow: 'hidden',
    },
    progressFill: {
        height: 3,
        backgroundColor: '#fff',
    },
    errorTitle: {
        color: '#fff',
        fontSize: 15,
        textAlign: 'center',
        lineHeight: 21,
    },
    actionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        minHeight: 40,
        paddingHorizontal: 16,
        borderRadius: 20,
        backgroundColor: 'rgba(255,255,255,0.16)',
    },
    actionText: {
        ...Typography.default('semiBold'),
        color: '#fff',
        fontSize: 14,
    },
});
