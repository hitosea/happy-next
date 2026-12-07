import { Directory, File, Paths } from 'expo-file-system';
import { MMKV } from 'react-native-mmkv';
import { safeMmkvSet } from './safeMmkv';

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
