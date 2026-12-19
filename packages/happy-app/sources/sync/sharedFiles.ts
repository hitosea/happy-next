import { getMediaFileInfo, type FilePreviewChunkResponse, type OpenFileDownloadResponse, type OpenFilePreviewResponse, type OpenSharedFileRequest, type SharedFile, type SharedFileVariant } from 'happy-wire';
import { apiSocket } from './apiSocket';
import { storage } from './storage';
import { loadFilePreview } from '@/components/FilePreview/loadFilePreview';
import { downloadFile, type DownloadProgress, type DownloadRpc } from '@/components/FilePreview/downloadFile';
import { cacheSharedFile, createSharedFileCacheWriter, peekCachedSharedFile, readCachedSharedFile } from './sharedFileCache';

/**
 * Files an agent shared, fetched from the session's machine. The daemon is asked first, so a file
 * still loads once its session has gone offline; the session itself answers when the daemon cannot
 * (it is offline, predates shared files, or this account cannot reach the machine). A transfer stays
 * with whichever side opened it, since its token means nothing to the other.
 */
export function sharedFileRpc(sessionId: string): DownloadRpc<OpenSharedFileRequest> {
    let machineId: string | null = null;
    return {
        open: async (request) => {
            const machine = storage.getState().sessions[sessionId]?.metadata?.machineId;
            if (machine) {
                const response = await apiSocket.machineRPC<OpenFileDownloadResponse, OpenSharedFileRequest>(machine, 'openSharedFile', request)
                    .catch(() => null);
                if (typeof response?.success === 'boolean') {
                    machineId = machine;
                    return response;
                }
            }
            machineId = null;
            return apiSocket.sessionRPC<OpenFileDownloadResponse, OpenSharedFileRequest>(sessionId, 'openSharedFile', request);
        },
        chunk: (token, offset) => machineId
            ? apiSocket.machineRPC<FilePreviewChunkResponse, { token: string; offset: number }>(machineId, 'readSharedFileChunk', { token, offset })
            : apiSocket.sessionRPC<FilePreviewChunkResponse, { token: string; offset: number }>(sessionId, 'readSharedFileChunk', { token, offset }),
        close: (token) => machineId
            ? apiSocket.machineRPC(machineId, 'closeSharedFile', { token, offset: 0 })
            : apiSocket.sessionRPC(sessionId, 'closeSharedFile', { token, offset: 0 }),
    };
}

export type SharedFileRef = { path: string; version: string } | { callId: string };

export function sharedFileCacheKey(sessionId: string, ref: SharedFileRef, variant: SharedFileVariant) {
    return JSON.stringify('callId' in ref ? [sessionId, 'call', ref.callId, variant] : [sessionId, ref.path, ref.version, variant]);
}

export function sharedFileMediaCacheKey(sessionId: string, file: Pick<SharedFile, 'path' | 'version'>) {
    return sharedFileCacheKey(sessionId, { path: file.path, version: file.version }, 'original');
}

/** The local URI of a cached audio/video shared file, without waiting; null when not downloaded yet. */
export function peekSharedFileMediaUri(sessionId: string, file: Pick<SharedFile, 'path' | 'version'>): string | null {
    return peekCachedSharedFile(sharedFileMediaCacheKey(sessionId, file));
}

/** Reads the local URI of a cached audio/video shared file (including IndexedDB on web). */
export function readSharedFileMediaUri(sessionId: string, file: Pick<SharedFile, 'path' | 'version'>): Promise<string | null> {
    return readCachedSharedFile(sharedFileMediaCacheKey(sessionId, file));
}

/**
 * Fetch a shared audio/video file into the device cache and return its local URI. Chunks stream to
 * disk (or an IndexedDB-backed Blob on web), so large recordings never sit whole in memory during
 * transfer, and a later play reuses the cached copy without touching the network.
 */
export async function loadSharedFileMedia(
    sessionId: string,
    file: SharedFile,
    signal: AbortSignal,
    onProgress: (progress: DownloadProgress) => void,
): Promise<string> {
    const key = sharedFileMediaCacheKey(sessionId, file);
    const cached = await readCachedSharedFile(key);
    if (cached) return cached;
    const media = getMediaFileInfo(file.name, file.mimeType);
    const mimeType = media?.mimeType ?? file.mimeType ?? '';
    const writer = createSharedFileCacheWriter(key, file.name, mimeType);
    try {
        await downloadFile(
            { sessionId, path: file.path, variant: 'original' as const },
            sharedFileRpc(sessionId),
            signal,
            {
                start: (metadata) => writer.start({ path: metadata.path, mimeType: mimeType || metadata.mimeType }),
                write: (data) => writer.write(data),
            },
            onProgress,
        );
        return await writer.commit();
    } catch (error) {
        writer.abort();
        throw error;
    }
}

// The chat list asks for every visible image at once; a few transfers at a time keep the socket
// free for messages, and two views of one image share a transfer.
const MAX_CONCURRENT_LOADS = 3;
let running = 0;
const waiting: (() => void)[] = [];
const inFlight = new Map<string, Promise<string>>();

async function withSlot<T>(task: () => Promise<T>): Promise<T> {
    if (running >= MAX_CONCURRENT_LOADS) await new Promise<void>((resolve) => waiting.push(resolve));
    running++;
    try {
        return await task();
    } finally {
        running--;
        waiting.shift()?.();
    }
}

/**
 * A URI for a shared image, from the device's cache or else fetched and cached. Throws a
 * FilePreviewLoadError when the machine refuses or cannot serve it.
 */
export function loadSharedImage(sessionId: string, ref: SharedFileRef, variant: SharedFileVariant): Promise<string> {
    const key = sharedFileCacheKey(sessionId, ref, variant);
    let loading = inFlight.get(key);
    if (!loading) {
        loading = (async () => {
            const cached = await readCachedSharedFile(key);
            if (cached) return cached;
            const rpc = sharedFileRpc(sessionId);
            const loaded = await withSlot(() => loadFilePreview<OpenSharedFileRequest>(
                { sessionId, variant, ...('callId' in ref ? { callId: ref.callId } : { path: ref.path }) },
                {
                    ...rpc,
                    open: async (request) => {
                        const response = await rpc.open(request);
                        return response.success && response.kind !== 'image'
                            ? { success: false, code: 'unavailable', error: 'not_an_image' }
                            : response as OpenFilePreviewResponse;
                    },
                },
                new AbortController().signal,
            ));
            return cacheSharedFile(key, loaded.data, loaded.metadata.mimeType);
        })().finally(() => inFlight.delete(key));
        inFlight.set(key, loading);
    }
    return loading;
}
