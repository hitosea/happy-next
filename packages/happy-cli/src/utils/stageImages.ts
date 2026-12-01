import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { FILE_ATTACHMENTS_DIR } from 'happy-wire';
import type { ImageContent } from '@/api/types';
import { excludeAttachmentsFromGit } from '@/modules/common/fileUpload';
import { logger } from '@/ui/logger';
import { downloadImageBuffer, type DownloadedImageBuffer } from './downloadImage';

const DEFAULT_DOWNLOAD_CONCURRENCY = 4;
const gitExcludedWorkspaces = new Set<string>();

function batchFolderName(now: Date): string {
    const pad = (value: number) => String(value).padStart(2, '0');
    const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    return `${date}-${time}-${randomBytes(3).toString('hex')}`;
}

function extensionForMimeType(mimeType: string): string {
    switch (mimeType.toLowerCase()) {
        case 'image/png':
            return '.png';
        case 'image/webp':
            return '.webp';
        case 'image/gif':
            return '.gif';
        case 'image/jpeg':
        case 'image/jpg':
        default:
            return '.jpg';
    }
}

export interface StageImagesOptions {
    concurrency?: number;
    download?: (url: string) => Promise<DownloadedImageBuffer>;
    now?: Date;
}

/**
 * Downloads chat images into a fresh folder under `<workingDirectory>/.happy-next/attachments/`
 * (kept out of `git status` via `.git/info/exclude`) and returns their local absolute paths in
 * their original order.
 *
 * Staging images to disk instead of inlining base64 into model prompts keeps multi-image turns
 * (up to 20 images) well below provider HTTP body limits and avoids re-sending large base64 blobs
 * on every subsequent turn.
 */
export async function stageImagesToWorkspace(
    workingDirectory: string,
    images: ImageContent[],
    options: StageImagesOptions = {},
): Promise<string[]> {
    if (images.length === 0) return [];

    const root = resolve(workingDirectory);
    if (!gitExcludedWorkspaces.has(root)) {
        gitExcludedWorkspaces.add(root);
        await excludeAttachmentsFromGit(root).catch((error) => {
            logger.debug('[stageImages] Failed to exclude attachments from git:', error);
        });
    }

    const folder = join(root, FILE_ATTACHMENTS_DIR, batchFolderName(options.now ?? new Date()));
    await mkdir(folder, { recursive: true });

    const download = options.download ?? downloadImageBuffer;
    const concurrency = Math.max(1, Math.min(options.concurrency ?? DEFAULT_DOWNLOAD_CONCURRENCY, images.length));
    const paths = new Array<string>(images.length);
    const padWidth = Math.max(2, String(images.length).length);
    let nextIndex = 0;

    try {
        const workers = Array.from({ length: concurrency }, async () => {
            while (true) {
                const index = nextIndex++;
                if (index >= images.length) return;
                const image = images[index]!;
                const downloaded = await download(image.url);
                const mimeType = downloaded.mimeType || image.mimeType || 'image/jpeg';
                const fileName = `image-${String(index + 1).padStart(padWidth, '0')}${extensionForMimeType(mimeType)}`;
                const filePath = join(folder, fileName);
                await writeFile(filePath, downloaded.buffer);
                paths[index] = filePath;
            }
        });
        await Promise.all(workers);
        return paths;
    } catch (error) {
        await rm(folder, { recursive: true, force: true }).catch(() => {});
        throw error;
    }
}

/**
 * Appends staged local image paths to the user prompt so any agent can visually inspect them on
 * demand via its image-capable file reading tool.
 */
export function appendStagedImagesToPrompt(text: string, imagePaths: string[]): string {
    if (imagePaths.length === 0) return text;
    const block = [
        '<attached-images>',
        'The user attached these images to this message. Inspect them visually by opening the local files with your image-capable file reader (for example Read, read_file, view_image, or read_image) before answering:',
        ...imagePaths.map((filePath) => `- ${filePath}`),
        '</attached-images>',
    ].join('\n');
    return text.trim() ? `${text}\n\n${block}` : block;
}

/**
 * Downloads images into the workspace attachments directory and appends their paths to `text`.
 */
export async function stageAndAppendImagesToPrompt(
    workingDirectory: string,
    text: string,
    images: ImageContent[] | undefined,
    options?: StageImagesOptions,
): Promise<string> {
    if (!images?.length) return text;
    const paths = await stageImagesToWorkspace(workingDirectory, images, options);
    return appendStagedImagesToPrompt(text, paths);
}
