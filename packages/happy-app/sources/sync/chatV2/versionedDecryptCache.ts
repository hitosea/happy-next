/**
 * Versioned Decryption Cache & Isolated Ephemeral Stream Slots (Rev 2.1 §2.1, INV-12, R9, R11).
 *
 * Strictly enforces:
 * 1. Persisted cache key: `(accountKey, sessionId, stream, id, rowRevision)`.
 * 2. Mandatory `capturedEpoch` on every persisted cache write — stale in-flight or deferred
 *    decrypts NEVER write back after Clear Cache advances `cacheEpoch`.
 * 3. Bounded LRU capacity so 30-minute scrolling memory remains strictly capped.
 * 4. Independent ephemeral streaming slots `(accountKey, sessionId, turnId, partId)` using the
 *    `(streamEpoch, deltaSeq, snapshotThroughDeltaSeq)` triplet with terminal turn tombstones,
 *    never polluting persisted decryption cache.
 */

import {
    CacheEpoch,
    EncryptedContent,
    EphemeralStreamDelta,
    PersistedDecryptCacheKey,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    StreamKind,
    formatPersistedDecryptCacheKey,
} from './contracts';
import {
    EphemeralStreamSlotState,
    clearEphemeralStreamState,
    reduceEphemeralStreamState,
} from './projection';

export interface VersionedDecryptCacheOptions<T = string> {
    accountKey: string;
    getCurrentEpoch: () => CacheEpoch;
    decrypt: (content: EncryptedContent) => T;
    /** Maximum persisted entries retained in LRU cache (default 2000). */
    maxEntries?: number;
}

export interface VersionedDecryptCacheStats {
    size: number;
    maxEntries: number;
    hits: number;
    misses: number;
    staleEpochRejections: number;
    evictions: number;
    ephemeralSlotCount: number;
}

function deepCloneSlot(slot: EphemeralStreamSlotState): EphemeralStreamSlotState {
    return {
        ...slot,
        bufferedDeltas: { ...slot.bufferedDeltas },
    };
}

export class VersionedDecryptCache<T = string> {
    readonly accountKey: string;
    private readonly getCurrentEpoch: () => CacheEpoch;
    private readonly decryptFn: (content: EncryptedContent) => T;
    private readonly maxEntries: number;

    // Insertion-ordered Map used as O(1) LRU cache for persisted rows ONLY.
    private readonly persistedCache = new Map<string, T>();

    // Completely separate ephemeral streaming slots + terminal turn tombstones (R9).
    private readonly ephemeralSlots = new Map<string, EphemeralStreamSlotState>();
    private readonly terminatedTurnKeys = new Set<string>();

    private hits = 0;
    private misses = 0;
    private staleEpochRejections = 0;
    private evictions = 0;

    constructor(options: VersionedDecryptCacheOptions<T>) {
        this.accountKey = options.accountKey;
        this.getCurrentEpoch = options.getCurrentEpoch;
        this.decryptFn = options.decrypt;
        this.maxEntries = Math.max(16, options.maxEntries ?? 2_000);
    }

    private isEpochStale(capturedEpoch: CacheEpoch): boolean {
        return capturedEpoch !== this.getCurrentEpoch();
    }

    private touchAndGet(formattedKey: string): T | undefined {
        if (!this.persistedCache.has(formattedKey)) {
            return undefined;
        }
        const value = this.persistedCache.get(formattedKey)!;
        // Move to most-recently-used position.
        this.persistedCache.delete(formattedKey);
        this.persistedCache.set(formattedKey, value);
        return value;
    }

    private insertLru(formattedKey: string, value: T): void {
        if (this.persistedCache.has(formattedKey)) {
            this.persistedCache.delete(formattedKey);
        }
        this.persistedCache.set(formattedKey, value);
        while (this.persistedCache.size > this.maxEntries) {
            const oldestKey = this.persistedCache.keys().next().value;
            if (oldestKey === undefined) break;
            this.persistedCache.delete(oldestKey);
            this.evictions += 1;
        }
    }

    /**
     * Synchronously resolves or decrypts a persisted row, enforcing `capturedEpoch` BEFORE and AFTER
     * decryption so Clear Cache can never be resurrected by stale work (INV-12 / R11).
     */
    getOrDecrypt(
        key: Omit<PersistedDecryptCacheKey, 'accountKey'>,
        content: EncryptedContent,
        capturedEpoch: CacheEpoch,
    ): T {
        if (this.isEpochStale(capturedEpoch)) {
            this.staleEpochRejections += 1;
            return this.decryptFn(content);
        }

        const formattedKey = formatPersistedDecryptCacheKey({
            accountKey: this.accountKey,
            ...key,
        });

        const existing = this.touchAndGet(formattedKey);
        if (existing !== undefined) {
            this.hits += 1;
            return existing;
        }

        this.misses += 1;
        const decoded = this.decryptFn(content);

        // Re-check epoch immediately before cache mutation (R11).
        if (this.isEpochStale(capturedEpoch)) {
            this.staleEpochRejections += 1;
            return decoded;
        }
        this.insertLru(formattedKey, decoded);
        return decoded;
    }

    getOrDecryptMain(row: SessionMainMessageV2, capturedEpoch: CacheEpoch): T {
        return this.getOrDecrypt(
            {
                sessionId: row.sessionId,
                stream: 'main',
                id: row.id,
                rowRevision: row.rowRevision,
            },
            row.content,
            capturedEpoch,
        );
    }

    getOrDecryptProcess(row: SessionProcessMessageV2, capturedEpoch: CacheEpoch): T {
        return this.getOrDecrypt(
            {
                sessionId: row.sessionId,
                stream: 'process',
                id: row.id,
                rowRevision: row.rowRevision,
            },
            row.content,
            capturedEpoch,
        );
    }

    /**
     * Async decryption helper guarded by `capturedEpoch`: if `cacheEpoch` advances while
     * `asyncDecrypt` is awaiting, returns `{ cached: false, value }` without polluting the cache.
     */
    async getOrDecryptAsync(
        key: Omit<PersistedDecryptCacheKey, 'accountKey'>,
        content: EncryptedContent,
        capturedEpoch: CacheEpoch,
        asyncDecrypt: (content: EncryptedContent) => Promise<T>,
    ): Promise<{ cached: boolean; value: T }> {
        if (this.isEpochStale(capturedEpoch)) {
            this.staleEpochRejections += 1;
            return { cached: false, value: await asyncDecrypt(content) };
        }

        const formattedKey = formatPersistedDecryptCacheKey({
            accountKey: this.accountKey,
            ...key,
        });
        const existing = this.touchAndGet(formattedKey);
        if (existing !== undefined) {
            this.hits += 1;
            return { cached: true, value: existing };
        }

        this.misses += 1;
        const decoded = await asyncDecrypt(content);
        if (this.isEpochStale(capturedEpoch)) {
            this.staleEpochRejections += 1;
            return { cached: false, value: decoded };
        }
        this.insertLru(formattedKey, decoded);
        return { cached: true, value: decoded };
    }

    peek(key: Omit<PersistedDecryptCacheKey, 'accountKey'>): T | undefined {
        const formattedKey = formatPersistedDecryptCacheKey({
            accountKey: this.accountKey,
            ...key,
        });
        return this.persistedCache.get(formattedKey);
    }

    invalidateSession(sessionId: string): void {
        const prefix = `${this.accountKey}:${sessionId}:`;
        for (const k of [...this.persistedCache.keys()]) {
            if (k.startsWith(prefix)) {
                this.persistedCache.delete(k);
            }
        }
        const ePrefix = `ephemeral:${this.accountKey}:${sessionId}:`;
        for (const k of [...this.ephemeralSlots.keys()]) {
            if (k.startsWith(ePrefix)) {
                this.ephemeralSlots.delete(k);
            }
        }
        const tPrefix = `${sessionId}::`;
        for (const k of [...this.terminatedTurnKeys]) {
            if (k.startsWith(tPrefix)) {
                this.terminatedTurnKeys.delete(k);
            }
        }
    }

    invalidateSessionStream(sessionId: string, stream: StreamKind): void {
        const prefix = `${this.accountKey}:${sessionId}:${stream}:`;
        for (const k of [...this.persistedCache.keys()]) {
            if (k.startsWith(prefix)) {
                this.persistedCache.delete(k);
            }
        }
    }

    clearAll(): void {
        this.persistedCache.clear();
        this.ephemeralSlots.clear();
        this.terminatedTurnKeys.clear();
    }

    // --- Independent Ephemeral Streaming Slots (Decoupled from Persisted Cache) ---

    private turnTermKey(sessionId: string, turnId: string): string {
        return `${sessionId}::${turnId}`;
    }

    private ephemeralKey(sessionId: string, turnId: string, partId: string): string {
        return `ephemeral:${this.accountKey}:${sessionId}:${turnId}:${partId}`;
    }

    applyEphemeralStreamDelta(
        delta: EphemeralStreamDelta,
        capturedEpoch: CacheEpoch,
    ): EphemeralStreamSlotState | null {
        if (this.isEpochStale(capturedEpoch)) {
            this.staleEpochRejections += 1;
            return null;
        }
        const slotKey = this.ephemeralKey(delta.sessionId, delta.turnId, delta.partId);
        if (this.terminatedTurnKeys.has(this.turnTermKey(delta.sessionId, delta.turnId))) {
            const existing = this.ephemeralSlots.get(slotKey);
            const tombstone: EphemeralStreamSlotState = existing
                ? clearEphemeralStreamState(existing, { turnTerminated: true })
                : {
                      streamEpoch: delta.triplet.streamEpoch,
                      closedThroughStreamEpoch: delta.triplet.streamEpoch,
                      turnTerminated: true,
                      lastAppliedDeltaSeq: 0,
                      snapshotThroughDeltaSeq: 0,
                      status: 'cleared',
                      assembledPayload: '',
                      bufferedDeltas: {},
                  };
            this.ephemeralSlots.set(slotKey, tombstone);
            return deepCloneSlot(tombstone);
        }

        const next = reduceEphemeralStreamState(this.ephemeralSlots.get(slotKey), delta);
        this.ephemeralSlots.set(slotKey, next);
        return deepCloneSlot(next);
    }

    markTurnTerminated(sessionId: string, turnId: string): void {
        this.terminatedTurnKeys.add(this.turnTermKey(sessionId, turnId));
        const prefix = `ephemeral:${this.accountKey}:${sessionId}:${turnId}:`;
        for (const [k, state] of this.ephemeralSlots.entries()) {
            if (k.startsWith(prefix)) {
                this.ephemeralSlots.set(
                    k,
                    clearEphemeralStreamState(state, { turnTerminated: true }),
                );
            }
        }
    }

    getEphemeralSlot(
        sessionId: string,
        turnId: string,
        partId: string,
    ): EphemeralStreamSlotState | undefined {
        const slot = this.ephemeralSlots.get(this.ephemeralKey(sessionId, turnId, partId));
        return slot ? deepCloneSlot(slot) : undefined;
    }

    getAllEphemeralSlotsForSession(
        sessionId: string,
    ): Record<string, Record<string, EphemeralStreamSlotState>> {
        const prefix = `ephemeral:${this.accountKey}:${sessionId}:`;
        const byTurn: Record<string, Record<string, EphemeralStreamSlotState>> = {};
        for (const [key, state] of this.ephemeralSlots.entries()) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const sep = rest.indexOf(':');
            if (sep <= 0) continue;
            const turnId = rest.slice(0, sep);
            const partId = rest.slice(sep + 1);
            if (!byTurn[turnId]) byTurn[turnId] = {};
            byTurn[turnId][partId] = deepCloneSlot(state);
        }
        return byTurn;
    }

    // --- Inspection & Telemetry ---

    getPersistedKeys(): string[] {
        return [...this.persistedCache.keys()].sort();
    }

    getStats(): VersionedDecryptCacheStats {
        return {
            size: this.persistedCache.size,
            maxEntries: this.maxEntries,
            hits: this.hits,
            misses: this.misses,
            staleEpochRejections: this.staleEpochRejections,
            evictions: this.evictions,
            ephemeralSlotCount: this.ephemeralSlots.size,
        };
    }
}
