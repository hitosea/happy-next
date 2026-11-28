/**
 * Thumbnails of shared images, so the app's chat list never loads an original.
 *
 * sharp (libvips) is an optional dependency: a machine where its prebuilt binary did not install
 * still runs the CLI, and the app then shows small images whole and large ones as files.
 * Thumbnails are cached on disk by the file's identity and version and pruned to a fixed count.
 */

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type SharpModule from 'sharp';
import { SHARED_IMAGE_THUMBNAIL_EDGE } from 'happy-wire';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';

const MAX_CACHED_THUMBNAILS = 500;
/** libvips refuses inputs above this many pixels, so a decompression bomb cannot stall the CLI. */
const MAX_INPUT_PIXELS = 100_000_000;

let sharpLoading: Promise<typeof SharpModule | null> | null = null;
let sharpLoaded: typeof SharpModule | null | undefined;

/**
 * The sharp module, or null when it is not installed for this platform. Loaded once; a session
 * and the daemon start it early so `thumbnailsSupported` knows the answer by the first message.
 */
export function loadSharp(): Promise<typeof SharpModule | null> {
    sharpLoading ??= import('sharp')
        .then((module) => (module.default ?? module) as typeof SharpModule)
        .catch((error) => {
            logger.debug('[SharedFile] sharp unavailable; thumbnails disabled', error);
            return null;
        })
        .then((module) => (sharpLoaded = module));
    return sharpLoading;
}

/** Whether this machine can make thumbnails; false until sharp has finished loading. */
export function thumbnailsSupported(): boolean {
    return !!sharpLoaded;
}

function cacheDirectory() {
    return join(configuration.happyHomeDir, 'thumbnails');
}

async function prune(directory: string) {
    const names = await readdir(directory);
    if (names.length <= MAX_CACHED_THUMBNAILS) return;
    const entries = await Promise.all(names.map(async (name) => {
        const path = join(directory, name);
        return { path, time: (await stat(path).catch(() => null))?.mtimeMs ?? 0 };
    }));
    entries.sort((a, b) => a.time - b.time);
    await Promise.all(entries.slice(0, entries.length - MAX_CACHED_THUMBNAILS).map((entry) => unlink(entry.path).catch(() => {})));
}

/**
 * A WebP thumbnail of an image, or null when sharp is unavailable or cannot decode it. `key` names
 * the file version, so a changed file gets a new thumbnail; `read` loads the image on a cache miss.
 */
export async function makeThumbnail(key: string, read: () => Promise<Buffer>): Promise<Buffer | null> {
    const sharp = await loadSharp();
    if (!sharp) return null;
    const directory = cacheDirectory();
    const path = join(directory, `${createHash('sha256').update(key).digest('hex')}.webp`);
    const cached = await readFile(path).catch(() => null);
    if (cached) return cached;
    const data = await read();
    try {
        const thumbnail = await sharp(data, { limitInputPixels: MAX_INPUT_PIXELS, animated: false })
            .rotate()
            .resize(SHARED_IMAGE_THUMBNAIL_EDGE, SHARED_IMAGE_THUMBNAIL_EDGE, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 72 })
            .toBuffer();
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(path, thumbnail, { mode: 0o600 });
        void prune(directory).catch(() => {});
        return thumbnail;
    } catch (error) {
        logger.debug('[SharedFile] Cannot make thumbnail', error);
        return null;
    }
}
