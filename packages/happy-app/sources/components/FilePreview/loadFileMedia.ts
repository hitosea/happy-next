import { Platform } from 'react-native';
import { Directory, Paths } from 'expo-file-system';
import type { OpenFileDownloadRequest } from 'happy-wire';
import { openFileWriteSink, type FileWriteSink } from '@/utils/fileWriteSink';
import {
    downloadFile,
    type DownloadMetadata,
    type DownloadProgress,
    type DownloadRpc,
} from './downloadFile';

const FALLBACK_EXTENSIONS: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/flac': 'flac',
    'audio/amr': 'amr',
    'audio/x-ms-wma': 'wma',
    'audio/aiff': 'aiff',
    'audio/x-caf': 'caf',
    'video/mp4': 'mp4',
    'video/x-m4v': 'm4v',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi',
    'video/x-ms-wmv': 'wmv',
    'video/x-flv': 'flv',
    'video/mpeg': 'mpeg',
    'video/ogg': 'ogv',
    'video/3gpp': '3gp',
};

/** Safe ASCII filename with preserved media extension for WebView/native media players. */
export function mediaTempFileName(fileName: string, mimeType: string): string {
    const base = fileName.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
    if (/^[a-z0-9]{1,10}$/.test(ext)) return `media.${ext}`;
    const normalized = mimeType.split(';')[0].trim().toLowerCase();
    return `media.${FALLBACK_EXTENSIONS[normalized] ?? 'bin'}`;
}

export type LoadedFileMedia = {
    uri: string;
    metadata: DownloadMetadata;
    cleanup: () => void;
};

/**
 * Streams a file from the session/machine into a local temp file (native) or Blob URL (web) so
 * large audio/video files never sit whole in JS memory as Base64.
 */
export async function loadFileMedia(
    request: OpenFileDownloadRequest,
    rpc: DownloadRpc<OpenFileDownloadRequest>,
    fileName: string,
    mimeType: string,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
): Promise<LoadedFileMedia> {
    if (Platform.OS === 'web') {
        const parts: Uint8Array<ArrayBuffer>[] = [];
        let resolvedMime = mimeType;
        const metadata = await downloadFile(
            request,
            rpc,
            signal,
            {
                start: (meta) => {
                    parts.length = 0;
                    resolvedMime = mimeType || meta.mimeType;
                },
                write: (chunk) => {
                    parts.push(chunk);
                },
            },
            onProgress,
        );
        const blob = new Blob(parts, { type: resolvedMime });
        parts.length = 0;
        const uri = URL.createObjectURL(blob);
        return {
            uri,
            metadata,
            cleanup: () => {
                try {
                    URL.revokeObjectURL(uri);
                } catch {
                    /* Ignore revoke errors. */
                }
            },
        };
    }

    const directory = new Directory(
        Paths.cache,
        `file-media-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    );
    let fileSink: FileWriteSink | null = null;
    const cleanup = () => {
        try {
            fileSink?.close();
        } catch {
            /* Ignore close errors. */
        }
        try {
            if (directory.exists) directory.delete();
        } catch {
            /* Temporary cache is safe to leave on failure. */
        }
    };

    try {
        const metadata = await downloadFile(
            request,
            rpc,
            signal,
            {
                start: (meta) => {
                    const targetName = mediaTempFileName(fileName, mimeType || meta.mimeType);
                    fileSink = openFileWriteSink(directory, targetName, { createDirectory: true });
                },
                write: (chunk) => {
                    fileSink?.write(chunk);
                },
            },
            onProgress,
        );
        const activeSink = fileSink as FileWriteSink | null;
        if (!activeSink) {
            cleanup();
            throw new Error('Media sink not initialized');
        }
        activeSink.close();
        return {
            uri: activeSink.uri,
            metadata,
            cleanup,
        };
    } catch (error) {
        cleanup();
        throw error;
    }
}
