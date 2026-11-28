import type { FilePreviewChunkResponse, OpenFileDownloadResponse, OpenFilePreviewResponse, OpenSharedFileRequest, SharedFileVariant } from 'happy-wire';
import { apiSocket } from './apiSocket';
import { storage } from './storage';
import { loadFilePreview } from '@/components/FilePreview/loadFilePreview';
import type { DownloadRpc } from '@/components/FilePreview/downloadFile';
import { cacheSharedFile, readCachedSharedFile } from './sharedFileCache';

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
