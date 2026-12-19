/**
 * RPC handlers that serve granted files to the app: images an agent embedded or read, and files it
 * sent. The session process registers them for its own session; the daemon registers them for every
 * session on the machine, so a file still loads after its session went offline.
 *
 * `thumbnail` serves a WebP the CLI made, or the original when sharp is missing and the image is no
 * larger than SHARED_IMAGE_INLINE_LIMIT; `original` serves the file itself. The transfer then runs
 * like a file preview: a snapshot held in memory, read in chunks by token.
 */

import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import {
    FILE_DOWNLOAD_LIMIT,
    FILE_PREVIEW_BINARY_LIMIT,
    FILE_PREVIEW_CHUNK_SIZE,
    SHARED_IMAGE_INLINE_LIMIT,
    filePreviewChunkRequestSchema,
    getFilePreviewType,
    getMediaFileInfo,
    openSharedFileRequestSchema,
    type FilePreviewChunkResponse,
    type FilePreviewFailure,
    type OpenFileDownloadResponse,
} from 'happy-wire';
import { imageMimeType } from './imageInfo';
import { getSharedFileGrant, type SharedFileGrant } from './sharedFileStore';
import { makeThumbnail } from './sharedFileThumbnail';

/** Snapshots held at once across transfers; the oldest goes first when a new one does not fit. */
const SNAPSHOT_MEMORY_LIMIT = 128 * 1024 * 1024;
const SNAPSHOT_TTL_MS = 120_000;

class SharedFileError extends Error {
    constructor(readonly code: FilePreviewFailure['code'], message: string) {
        super(message);
    }
}

/** Open a granted file and check it is still the one granted; the caller closes the handle. */
async function openGranted(grant: SharedFileGrant) {
    if (await realpath(grant.path) !== grant.realPath) throw new SharedFileError('denied', 'file_changed');
    const handle = await open(grant.realPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== grant.dev || info.ino !== grant.ino) {
        await handle.close();
        throw new SharedFileError('denied', 'file_changed');
    }
    return { handle, info };
}

async function readWhole(handle: Awaited<ReturnType<typeof open>>, size: number, mtimeMs: number): Promise<Buffer> {
    const buffer = Buffer.alloc(size + 1);
    let offset = 0;
    while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset !== size || after.size !== size || after.mtimeMs !== mtimeMs) {
        throw new SharedFileError('unavailable', 'File changed while being read; retry');
    }
    return buffer.subarray(0, offset);
}

/**
 * Handlers for `openSharedFile`, `readSharedFileChunk` and `closeSharedFile`. A session passes its
 * own id and serves only its grants; the daemon passes none and serves the session a request names.
 */
export function createSharedFileHandlers(ownSessionId?: string) {
    const snapshots = new Map<string, { data: Buffer; timer: ReturnType<typeof setTimeout> }>();
    let held = 0;
    function release(token: string) {
        const snapshot = snapshots.get(token);
        if (!snapshot) return;
        clearTimeout(snapshot.timer);
        held -= snapshot.data.length;
        snapshots.delete(token);
    }

    async function load(grant: SharedFileGrant, variant: 'thumbnail' | 'original') {
        const { handle, info } = await openGranted(grant);
        try {
            const head = Buffer.alloc(Math.min(info.size, 16));
            await handle.read(head, 0, head.length, 0);
            const imageMime = imageMimeType(head);
            if (variant === 'original') {
                const limit = imageMime ? FILE_PREVIEW_BINARY_LIMIT : FILE_DOWNLOAD_LIMIT;
                if (info.size > limit) throw new SharedFileError('too_large', `File exceeds ${limit / 1024 / 1024} MiB`);
                const preview = getFilePreviewType(grant.path);
                const media = getMediaFileInfo(grant.path);
                return {
                    data: await readWhole(handle, info.size, info.mtimeMs),
                    kind: imageMime ? 'image' as const : preview?.kind ?? 'file' as const,
                    mimeType: imageMime ?? preview?.mimeType ?? media?.mimeType ?? 'application/octet-stream',
                };
            }
            if (!imageMime) throw new SharedFileError('denied', 'not_an_image');
            if (info.size > FILE_PREVIEW_BINARY_LIMIT) throw new SharedFileError('too_large', 'Image exceeds 20 MiB');
            const key = `${grant.realPath}:${info.ino}:${info.size}:${info.mtimeMs}`;
            const thumbnail = await makeThumbnail(key, () => readWhole(handle, info.size, info.mtimeMs));
            if (thumbnail) return { data: thumbnail, kind: 'image' as const, mimeType: 'image/webp' };
            if (info.size > SHARED_IMAGE_INLINE_LIMIT) throw new SharedFileError('too_large', 'no_thumbnail');
            return { data: await readWhole(handle, info.size, info.mtimeMs), kind: 'image' as const, mimeType: imageMime };
        } finally {
            await handle.close();
        }
    }

    return {
        async open(input: unknown): Promise<OpenFileDownloadResponse> {
            const parsed = openSharedFileRequestSchema.safeParse(input);
            if (!parsed.success) return { success: false, code: 'denied', error: 'Invalid shared file request' };
            const request = parsed.data;
            if (ownSessionId && request.sessionId !== ownSessionId) return { success: false, code: 'denied', error: 'other_session' };
            const grant = getSharedFileGrant(request.sessionId, request);
            if (!grant) return { success: false, code: 'denied', error: 'file_not_shared' };
            try {
                const { data, kind, mimeType } = await load(grant, request.variant);
                while (snapshots.size && held + data.length > SNAPSHOT_MEMORY_LIMIT) release(snapshots.keys().next().value!);
                const token = randomUUID();
                const timer = setTimeout(() => release(token), SNAPSHOT_TTL_MS);
                timer.unref();
                snapshots.set(token, { data, timer });
                held += data.length;
                return {
                    success: true, token, size: data.length, kind, mimeType,
                    path: grant.path, version: 'worktree', deleted: false,
                    diff: '', diffUnavailable: false, changed: false,
                };
            } catch (error) {
                if (error instanceof SharedFileError) return { success: false, code: error.code, error: error.message };
                const code = (error as NodeJS.ErrnoException).code;
                if (code === 'ENOENT' || code === 'ENOTDIR') return { success: false, code: 'unavailable', error: 'file_missing' };
                const denied = code === 'EACCES' || code === 'EPERM' || code === 'ELOOP';
                return { success: false, code: denied ? 'denied' : 'unavailable', error: 'Cannot read the file' };
            }
        },
        async chunk(input: unknown): Promise<FilePreviewChunkResponse> {
            const parsed = filePreviewChunkRequestSchema.safeParse(input);
            if (!parsed.success) return { success: false, code: 'denied', error: 'Invalid chunk request' };
            const { token, offset } = parsed.data;
            const snapshot = snapshots.get(token);
            if (!snapshot) return { success: false, code: 'expired', error: 'Transfer expired' };
            if (offset > snapshot.data.length) return { success: false, code: 'denied', error: 'Invalid chunk offset' };
            snapshot.timer.refresh();
            const end = Math.min(offset + FILE_PREVIEW_CHUNK_SIZE, snapshot.data.length);
            return { success: true, content: snapshot.data.subarray(offset, end).toString('base64'), nextOffset: end, done: end === snapshot.data.length };
        },
        async close(input: unknown) {
            const parsed = filePreviewChunkRequestSchema.safeParse(input);
            if (parsed.success) release(parsed.data.token);
            return { success: parsed.success };
        },
    };
}
