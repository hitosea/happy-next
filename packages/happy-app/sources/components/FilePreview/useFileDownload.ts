import * as React from 'react';
import { Platform } from 'react-native';
import { Directory, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import type { OpenFileDownloadRequest } from 'happy-wire';
import { Modal } from '@/modal';
import { t } from '@/text';
import {
    sessionOpenFileDownload,
    sessionReadFileDownloadChunk,
    sessionCloseFileDownload,
    machineOpenFileDownload,
    machineReadFileDownloadChunk,
    machineCloseFileDownload,
} from '@/sync/ops';
import { downloadFile, downloadFileName, type DownloadMetadata, type DownloadProgress, type DownloadSink } from './downloadFile';
import { FilePreviewLoadError, type LoadedFilePreview } from './loadFilePreview';
import { openFileWriteSink, type FileWriteSink } from '@/utils/fileWriteSink';

export function useFileDownload(
    sessionId: string,
    request: OpenFileDownloadRequest,
    cached?: LoadedFilePreview | null,
    machineId?: string | null
) {
    const download = React.useCallback((signal: AbortSignal, sink: DownloadSink, onProgress: (progress: DownloadProgress) => void) => downloadFile(request, machineId ? {
        open: (input) => machineOpenFileDownload(machineId, input),
        chunk: (token, offset) => machineReadFileDownloadChunk(machineId, token, offset),
        close: (token) => machineCloseFileDownload(machineId, token),
    } : {
        open: (input) => sessionOpenFileDownload(sessionId, input),
        chunk: (token, offset) => sessionReadFileDownloadChunk(sessionId, token, offset),
        close: (token) => sessionCloseFileDownload(sessionId, token),
    }, signal, sink, onProgress), [sessionId, machineId, request]);
    const resetKey = [sessionId, machineId ?? '', request.path, request.repoPath, request.version, request.revision, request.compare].join('\0');
    return useDownloadAndShare(resetKey, download, cached);
}

/**
 * Download a file into a temporary file and open the share sheet for it (a browser download on
 * web). `download` streams the file into the sink; `cached` bytes, when given, are shared as is.
 */
export function useDownloadAndShare(
    resetKey: string,
    download: (signal: AbortSignal, sink: DownloadSink, onProgress: (progress: DownloadProgress) => void) => Promise<DownloadMetadata>,
    cached?: LoadedFilePreview | null,
) {
    const [progress, setProgress] = React.useState<DownloadProgress | null>(null);
    const active = React.useRef<AbortController | null>(null);
    React.useEffect(() => {
        setProgress(null);
        return () => {
            active.current?.abort();
            active.current = null;
        };
    }, [resetKey]);

    const cancel = React.useCallback(() => {
        active.current?.abort();
        active.current = null;
        setProgress(null);
    }, []);

    const start = React.useCallback(async () => {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setProgress({ received: 0, total: null });
        let fileSink: FileWriteSink | null = null;
        const getFileSink = (): FileWriteSink | null => fileSink;
        let directory: Directory | undefined;
        const parts: Uint8Array<ArrayBuffer>[] = [];
        try {
            if (Platform.OS !== 'web' && !(await Sharing.isAvailableAsync()))
                throw new Error('Sharing unavailable');
            const sink = {
                start: (metadata: { path: string }) => {
                    if (Platform.OS !== 'web') {
                        const temporary = new Directory(Paths.cache, `download-${Date.now()}-${Math.random().toString(36).slice(2)}`);
                        directory = temporary;
                        fileSink = openFileWriteSink(directory, downloadFileName(metadata.path), {
                            createDirectory: true,
                        });
                    }
                },
                write: (bytes: Uint8Array<ArrayBuffer>) => {
                    const sink = getFileSink();
                    if (sink) sink.write(bytes);
                    else parts.push(bytes);
                },
            };
            let metadata;
            if (cached) {
                if (controller.signal.aborted) return;
                // Preserve the exact bytes already displayed, even if the working tree has changed.
                metadata = cached.metadata;
                sink.start(metadata);
                sink.write(new Uint8Array(cached.data));
                setProgress({ received: metadata.size, total: metadata.size });
            } else {
                metadata = await download(controller.signal, sink, (value) => {
                    if (!controller.signal.aborted) setProgress(value);
                });
            }
            const activeFileSink = getFileSink();
            activeFileSink?.close();
            if (controller.signal.aborted) return;
            if (Platform.OS === 'web') {
                const url = URL.createObjectURL(new Blob(parts, { type: metadata.mimeType }));
                const anchor = document.createElement('a');
                try {
                    anchor.href = url;
                    anchor.download = downloadFileName(metadata.path);
                    document.body.appendChild(anchor);
                    anchor.click();
                } finally {
                    anchor.remove();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                }
            } else if (activeFileSink) {
                await Sharing.shareAsync(activeFileSink.uri, {
                    mimeType: metadata.mimeType,
                    dialogTitle: downloadFileName(metadata.path),
                });
            }
        } catch (error) {
            if (!controller.signal.aborted)
                Modal.alert(t('common.error'), error instanceof FilePreviewLoadError && error.code === 'too_large'
                    ? t('files.preview.downloadTooLarge')
                    : error instanceof FilePreviewLoadError && error.code === 'denied'
                        ? t('files.preview.denied') : t('files.preview.downloadFailed'));
        } finally {
            getFileSink()?.close();
            try { if (directory?.exists) directory.delete(); } catch { /* Temporary cache is safe to remove later. */ }
            if (active.current === controller) {
                active.current = null;
                setProgress(null);
            }
        }
    }, [download, cached]);

    return { start, cancel, progress, downloading: progress !== null };
}
