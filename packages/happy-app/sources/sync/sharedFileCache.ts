import { Directory, File, Paths } from 'expo-file-system';
import { MMKV } from 'react-native-mmkv';
import { safeMmkvSet } from './safeMmkv';
import { openFileWriteSink, type FileWriteSink } from '@/utils/fileWriteSink';

/**
 * Shared images kept on the device, so one the user has seen loads again without the network —
 * also after its session or machine went offline. Files live in the cache directory; an MMKV index
 * maps each key to its file and last use, and the least recently used go once the total passes
 * the cap. Keys carry the file's version, so a changed file is fetched anew.
 */

const MAX_CACHE_BYTES = 300 * 1024 * 1024;
// Last use is rewritten at most this often per file, so scrolling past an image costs no write
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

type Entry = { name: string; size: number; usedAt: number };

const index = new MMKV({ id: 'shared-file-cache' });
const directory = new Directory(Paths.cache, 'shared-files');

const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const mediaExtensions: Record<string, string> = {
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/wav': 'wav',
    'audio/aac': 'aac',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/flac': 'flac',
    'video/mp4': 'mp4',
    'video/quicktime': 'mov',
    'video/webm': 'webm',
    'video/x-matroska': 'mkv',
    'video/x-msvideo': 'avi',
};

function readEntry(key: string): Entry | null {
    const raw = index.getString(key);
    if (!raw) return null;
    try {
        return JSON.parse(raw) as Entry;
    } catch {
        index.delete(key);
        return null;
    }
}

/** The cached file's URI, without waiting; null when it is not on the device. */
export function peekCachedSharedFile(key: string): string | null {
    const entry = readEntry(key);
    if (!entry) return null;
    const file = new File(directory, entry.name);
    if (!file.exists) {
        index.delete(key);
        return null;
    }
    if (Date.now() - entry.usedAt > TOUCH_INTERVAL_MS) safeMmkvSet(index, key, JSON.stringify({ ...entry, usedAt: Date.now() }));
    return file.uri;
}

export async function readCachedSharedFile(key: string): Promise<string | null> {
    return peekCachedSharedFile(key);
}

function evict() {
    const entries = index.getAllKeys().flatMap((key) => {
        const entry = readEntry(key);
        return entry ? [{ key, ...entry }] : [];
    });
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    entries.sort((a, b) => a.usedAt - b.usedAt);
    for (const entry of entries) {
        if (total <= MAX_CACHE_BYTES) break;
        try {
            new File(directory, entry.name).delete();
        } catch {
            // Already gone; the index entry goes either way
        }
        index.delete(entry.key);
        total -= entry.size;
    }
}

/** Keep a fetched file and return its URI. */
export async function cacheSharedFile(key: string, data: Uint8Array, mimeType: string): Promise<string> {
    if (!directory.exists) directory.create({ intermediates: true });
    const name = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.${extensions[mimeType] ?? 'bin'}`;
    const file = new File(directory, name);
    file.write(data);
    const previous = readEntry(key);
    if (previous) {
        try { new File(directory, previous.name).delete(); } catch { /* Replaced either way */ }
    }
    safeMmkvSet(index, key, JSON.stringify({ name, size: data.length, usedAt: Date.now() } satisfies Entry));
    evict();
    return file.uri;
}

type SharedFileCacheWriter = {
    start: (metadata: { path: string; mimeType: string }) => void;
    write: (data: Uint8Array<ArrayBuffer>) => void;
    commit: () => Promise<string>;
    abort: () => void;
};

function extensionFor(name: string, mimeType: string): string {
    const base = name.split(/[\\/]/).pop() || '';
    const dot = base.lastIndexOf('.');
    const extension = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
    if (/^[a-z0-9]{1,10}$/.test(extension)) return extension;
    return extensions[mimeType] ?? mediaExtensions[mimeType.split(';')[0].trim().toLowerCase()] ?? 'bin';
}

/**
 * Streams a shared file into the same LRU cache as images, without holding it whole in memory.
 * The extension comes from the original file name when possible so native players can identify it.
 */
export function createSharedFileCacheWriter(key: string, name: string, mimeType: string): SharedFileCacheWriter {
    const extension = extensionFor(name, mimeType);
    let fileName: string | null = null;
    let sink: FileWriteSink | null = null;
    let size = 0;
    let closed = false;
    return {
        start() {
            if (closed) throw new Error('Cache writer closed');
            fileName = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}.${extension}`;
            sink = openFileWriteSink(directory, fileName, { createDirectory: true });
            size = 0;
        },
        write(data) {
            if (!sink) throw new Error('Cache writer not started');
            sink.write(data);
            size += data.byteLength;
        },
        async commit() {
            if (closed) throw new Error('Cache writer closed');
            closed = true;
            if (!sink || !fileName) throw new Error('Cache writer not started');
            sink.close();
            const previous = readEntry(key);
            if (previous) {
                try { new File(directory, previous.name).delete(); } catch { /* Replaced either way */ }
            }
            safeMmkvSet(index, key, JSON.stringify({ name: fileName, size, usedAt: Date.now() } satisfies Entry));
            evict();
            return sink.uri;
        },
        abort() {
            closed = true;
            sink?.remove();
            sink = null;
            fileName = null;
        },
    };
}
