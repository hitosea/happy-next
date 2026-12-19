/**
 * Grants for files an agent shows the user (Markdown images and `send_file`).
 *
 * Only the CLI that observes an agent's message grants a file; the app then fetches it by path
 * and a path without a grant is refused. A grant pins the file's identity (realpath, device and
 * inode) so a later swap is caught. Grants live on disk, keyed by session and path, so the daemon
 * serves them after the session process is gone. Observing the same path again re-grants it, so an
 * image the agent regenerates in place shows its new contents.
 */

import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, fstatSync, writeFileSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { extractMarkdownLocalImages, getFilePreviewType, getMediaFileInfo, getSendFilePaths, type SharedFile, type SharedImage } from 'happy-wire';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { IMAGE_INFO_HEAD_BYTES, readImageInfo } from './imageInfo';
import { thumbnailsSupported } from './sharedFileThumbnail';
import { getToolImageRecord } from './toolImageStore';

const grantSchema = z.object({
    path: z.string(),
    realPath: z.string(),
    dev: z.number(),
    ino: z.number(),
});
export type SharedFileGrant = z.infer<typeof grantSchema>;

function grantPath(sessionId: string, path: string) {
    const key = createHash('sha256').update(JSON.stringify(['path', sessionId, path])).digest('hex');
    return join(configuration.happyHomeDir, 'shared-files', `${key}.json`);
}

/** An agent's path as an absolute one: `~/` is the home directory, relative is the working directory. */
export function absolutePath(path: string, workingDirectory: string | undefined): string | null {
    if (path.startsWith('~/')) return join(homedir(), path.slice(2));
    if (isAbsolute(path)) return resolve(path);
    return workingDirectory ? resolve(workingDirectory, path) : null;
}

const extensionMimeTypes: Record<string, string> = {
    txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

/**
 * Grant a file to the app and describe it, or null when it is not a regular readable file —
 * or, with `imagesOnly`, not an image the app shows. Never throws.
 */
export function grantSharedFile(
    sessionId: string,
    workingDirectory: string | undefined,
    rawPath: string,
    options: { imagesOnly?: boolean } = {},
): SharedFile | null {
    const path = absolutePath(rawPath, workingDirectory);
    if (!path) return null;
    let fd: number | null = null;
    try {
        const realPath = realpathSync(path);
        fd = openSync(realPath, constants.O_RDONLY | constants.O_NONBLOCK);
        const info = fstatSync(fd);
        if (!info.isFile()) return null;
        const head = Buffer.alloc(Math.min(info.size, IMAGE_INFO_HEAD_BYTES));
        const read = readSync(fd, head, 0, head.length, 0);
        const image = readImageInfo(head.subarray(0, read));
        if (options.imagesOnly && !image) return null;
        mkdirSync(join(configuration.happyHomeDir, 'shared-files'), { recursive: true, mode: 0o700 });
        const grant: SharedFileGrant = { path, realPath, dev: info.dev, ino: info.ino };
        writeFileSync(grantPath(sessionId, path), JSON.stringify(grant), { mode: 0o600 });
        const extension = basename(path).split('.').pop()?.toLowerCase() ?? '';
        const preview = getFilePreviewType(path);
        const media = getMediaFileInfo(path);
        return {
            path,
            name: basename(path),
            size: info.size,
            mimeType: image?.mimeType ?? preview?.mimeType ?? media?.mimeType ?? extensionMimeTypes[extension],
            ...(image ? { image: { width: image.width, height: image.height }, thumbnail: thumbnailsSupported() } : {}),
            version: createHash('sha256').update(`${realPath}:${info.ino}:${info.size}:${info.mtimeMs}`).digest('hex').slice(0, 16),
        };
    } catch (error) {
        logger.debug('[SharedFile] Cannot share file', rawPath, error);
        return null;
    } finally {
        if (fd !== null) closeSync(fd);
    }
}

/** The grant for a shared path, or for the image a tool call read; null when none was made. */
export function getSharedFileGrant(sessionId: string, ref: { path?: string; callId?: string }): SharedFileGrant | null {
    if (ref.callId) return getToolImageRecord(sessionId, ref.callId);
    if (!ref.path) return null;
    try {
        return grantSchema.parse(JSON.parse(readFileSync(grantPath(sessionId, ref.path), 'utf8')));
    } catch {
        return null;
    }
}

/** Grant the local images a reply embeds and describe them for the message's meta. */
export function shareMarkdownImages(sessionId: string, workingDirectory: string | undefined, text: string): SharedImage[] {
    return extractMarkdownLocalImages(text).flatMap((src) => {
        const file = grantSharedFile(sessionId, workingDirectory, src, { imagesOnly: true });
        return file ? [{ ...file, src }] : [];
    });
}

/** A `send_file` call's input with the files it names granted and described under `_files`. */
export function shareSendFileInput(sessionId: string, workingDirectory: string | undefined, input: unknown): unknown {
    const files = getSendFilePaths(input).flatMap((path) => grantSharedFile(sessionId, workingDirectory, path) ?? []);
    return { ...(input as object), _files: files };
}
