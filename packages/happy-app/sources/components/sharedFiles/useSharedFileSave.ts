import * as React from 'react';
import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { getMediaFileInfo, type SharedFile } from 'happy-wire';
import { downloadFileName, type DownloadProgress } from '@/components/FilePreview/downloadFile';
import { FilePreviewLoadError } from '@/components/FilePreview/loadFilePreview';
import { Modal } from '@/modal';
import { loadSharedFileMedia, readSharedFileMediaUri } from '@/sync/sharedFiles';
import { t } from '@/text';

/**
 * Hands a cached file to the browser download or native share sheet under its original filename.
 * Returns false when the cached file is missing on disk so the caller can re-fetch it into cache.
 */
async function shareCachedFile(uri: string, file: SharedFile): Promise<boolean> {
    const fileName = downloadFileName(file.name);
    if (Platform.OS === 'web') {
        const anchor = document.createElement('a');
        try {
            anchor.href = uri;
            anchor.download = fileName;
            document.body.appendChild(anchor);
            anchor.click();
        } finally {
            anchor.remove();
        }
        return true;
    }
    const source = new File(uri);
    if (!source.exists) return false;
    const directory = new Directory(Paths.cache, `share-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    let target: File;
    try {
        directory.create();
        target = new File(directory, fileName);
        source.copy(target);
    } catch {
        try { if (directory.exists) directory.delete(); } catch { /* Temporary cache is safe to remove later. */ }
        return false;
    }
    try {
        const media = getMediaFileInfo(file.name, file.mimeType);
        await Sharing.shareAsync(target.uri, {
            mimeType: media?.mimeType ?? file.mimeType ?? undefined,
            dialogTitle: fileName,
        });
    } finally {
        try { if (directory.exists) directory.delete(); } catch { /* Temporary cache is safe to remove later. */ }
    }
    return true;
}

/**
 * Saves a shared file through the system share sheet (or browser download). Downloads stream into
 * the shared 300 MB LRU cache so playback and saving reuse the same local copy in both directions.
 */
export function useSharedFileSave(sessionId: string, file: SharedFile) {
    const resetKey = `${sessionId}\0${file.path}\0${file.version}`;
    const [progress, setProgress] = React.useState<DownloadProgress | null>(null);
    const [downloading, setDownloading] = React.useState(false);
    const active = React.useRef<AbortController | null>(null);

    React.useEffect(() => {
        setProgress(null);
        setDownloading(false);
        return () => {
            active.current?.abort();
            active.current = null;
        };
    }, [resetKey]);

    const cancel = React.useCallback(() => {
        active.current?.abort();
        active.current = null;
        setProgress(null);
        setDownloading(false);
    }, []);

    const start = React.useCallback(async () => {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setDownloading(true);
        try {
            if (Platform.OS !== 'web' && !(await Sharing.isAvailableAsync())) {
                throw new Error('Sharing unavailable');
            }
            if (controller.signal.aborted) return;

            const cachedUri = await readSharedFileMediaUri(sessionId, file).catch(() => null);
            if (controller.signal.aborted) return;
            if (cachedUri && (await shareCachedFile(cachedUri, file))) return;
            if (controller.signal.aborted) return;

            setProgress({ received: 0, total: null });
            const uri = await loadSharedFileMedia(sessionId, file, controller.signal, (value) => {
                if (!controller.signal.aborted) setProgress(value);
            });
            if (controller.signal.aborted) return;
            setProgress(null);
            if (!(await shareCachedFile(uri, file))) {
                throw new Error('Cached file unavailable');
            }
        } catch (error) {
            if (!controller.signal.aborted) {
                Modal.alert(
                    t('common.error'),
                    error instanceof FilePreviewLoadError && error.code === 'too_large'
                        ? t('files.preview.downloadTooLarge')
                        : error instanceof FilePreviewLoadError && error.code === 'denied'
                            ? t('files.preview.denied')
                            : t('files.preview.downloadFailed'),
                );
            }
        } finally {
            if (active.current === controller) {
                active.current = null;
                setProgress(null);
                setDownloading(false);
            }
        }
    }, [sessionId, file]);

    return { start, cancel, progress, downloading };
}
