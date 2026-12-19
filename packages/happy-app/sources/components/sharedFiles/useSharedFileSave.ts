import * as React from 'react';
import type { SharedFile } from 'happy-wire';
import { downloadFile } from '@/components/FilePreview/downloadFile';
import { useDownloadAndShare } from '@/components/FilePreview/useFileDownload';
import { sharedFileRpc } from '@/sync/sharedFiles';

/** Saves a shared file through the system share sheet (or a browser download on web). */
export function useSharedFileSave(sessionId: string, file: SharedFile) {
    const download = React.useCallback(
        (
            signal: AbortSignal,
            sink: Parameters<typeof downloadFile>[3],
            onProgress: Parameters<typeof downloadFile>[4],
        ) =>
            downloadFile(
                { sessionId, path: file.path, variant: 'original' as const },
                sharedFileRpc(sessionId),
                signal,
                sink,
                onProgress,
            ),
        [sessionId, file.path],
    );
    return useDownloadAndShare(`${sessionId}\0${file.path}\0${file.version}`, download);
}
