import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('expo-sqlite', () => ({
    openDatabaseAsync: vi.fn(),
}));

import {
    CacheEpoch,
    ReadingPosition,
    RowHeightCacheKey,
    SessionMainMessageV2,
    SessionProcessMessageV2,
    formatRowHeightCacheKey,
} from '../contracts';
import { InMemoryChatV2Repository } from './v2Repository.memory';
import {
    SQLiteChatV2Repository,
    SQLiteDatabaseLike,
    SQLiteExecutorLike,
    SQLiteWriteTimeoutError,
    V2_SQLITE_DATABASE_NAME,
    V2_SQLITE_TABLES,
} from './v2Repository.native';
import {
    BroadcastChannelLike,
    IndexedDBChatV2Repository,
    StorageEventTargetLike,
    StorageLike,
    V2_IDB_STORES,
} from './v2Repository';
import { ChatV2Repository } from './v2Repository.types';

// ============================================================================
// Fixtures
// ============================================================================

function makeMainRow(
    seq: number,
    overrides: Partial<SessionMainMessageV2> = {},
): SessionMainMessageV2 {
    return {
        id: `m_${seq}`,
        sessionId: 'sess_1',
        mainSeq: seq,
        localId: `loc_${seq}`,
        turnId: null,
        partId: null,
        turnOrdinal: null,
        itemType: 'user',
        isReadable: true,
        readableThrough: seq,
        landmark: seq === 1 ? 'prompt' : null,
        relatedMainId: null,
        cardId: null,
        cardState: null,
        decisionVersion: null,
        rowRevision: 1,
        changeSeq: String(seq),
        content: { t: 'encrypted', c: `cipher_main_${seq}` },
        previewCiphertext: null,
        sentBy: null,
        sentByName: null,
        turnControl: null,
        createdAt: 1_700_000_000_000 + seq,
        updatedAt: 1_700_000_000_000 + seq,
        ...overrides,
    };
}

function makeProcessRow(
    turnId: string,
    processSeq: number,
    overrides: Partial<SessionProcessMessageV2> = {},
): SessionProcessMessageV2 {
    return {
        id: `p_${turnId}_${processSeq}`,
        sessionId: 'sess_1',
        turnId,
        processSeq,
        localId: null,
        partId: `part_${processSeq}`,
        turnOrdinal: processSeq - 1,
        afterMainSeq: 2,
        promotedToMainId: null,
        promotedToMainSeq: null,
        promotedAtChangeSeq: null,
        partKind: 'reasoning',
        rowRevision: 1,
        changeSeq: String(processSeq),
        content: { t: 'encrypted', c: `cipher_proc_${processSeq}` },
        createdAt: 1_700_000_000_000 + processSeq,
        updatedAt: 1_700_000_000_000 + processSeq,
        ...overrides,
    };
}

function makeHeightKey(
    id: string,
    overrides: Partial<RowHeightCacheKey> = {},
): RowHeightCacheKey {
    return {
        accountKey: 'acct_1',
        sessionId: 'sess_1',
        stream: 'main',
        id,
        rowRevision: 1,
        effectiveWidth: 390,
        fontScale: 1,
        rendererVersion: 'v2.1',
        layoutMode: 'default',
        platform: 'ios',
        ...overrides,
    };
}

// ============================================================================
// Realistic In-Memory SQLite Driver for Testing Exact SQL in `v2Repository.native.ts`
// ============================================================================

class FakeSQLiteV2Database implements SQLiteDatabaseLike {
    readonly executedSql: string[] = [];
    exclusiveTxnCount = 0;

    private accountMeta = new Map<string, { account_key: string; cache_epoch: number; updated_at: number }>();
    private mainRows = new Map<
        string,
        {
            account_key: string;
            session_id: string;
            id: string;
            main_seq: number;
            row_revision: number;
            change_seq: string;
            row_json: string;
            updated_at: number;
        }
    >();
    private procRows = new Map<
        string,
        {
            account_key: string;
            session_id: string;
            turn_id: string;
            id: string;
            process_seq: number;
            row_revision: number;
            change_seq: string;
            row_json: string;
            updated_at: number;
        }
    >();
    private sessionStates = new Map<string, { state_json: string; updated_at: number }>();
    private turnStates = new Map<string, { state_json: string; updated_at: number }>();
    private readingPositions = new Map<string, { position_json: string; saved_at: number }>();
    private rowHeights = new Map<
        string,
        {
            full_key: string;
            account_key: string;
            session_id: string;
            layout_signature: string;
            height: number;
            measured_at: number;
        }
    >();

    async execAsync(source: string): Promise<void> {
        this.executedSql.push(source);
    }

    async withExclusiveTransactionAsync(
        task: (txn: SQLiteExecutorLike) => Promise<void>,
    ): Promise<void> {
        this.exclusiveTxnCount += 1;
        // True transactional rollback snapshot so throwing inside `task` rolls back ALL tables (R10 / R12)!
        const snapAccountMeta = new Map(this.accountMeta);
        const snapMainRows = new Map(this.mainRows);
        const snapProcRows = new Map(this.procRows);
        const snapSessionStates = new Map(this.sessionStates);
        const snapTurnStates = new Map(this.turnStates);
        const snapReadingPositions = new Map(this.readingPositions);
        const snapRowHeights = new Map(this.rowHeights);
        try {
            await task(this);
        } catch (err) {
            this.accountMeta = snapAccountMeta;
            this.mainRows = snapMainRows;
            this.procRows = snapProcRows;
            this.sessionStates = snapSessionStates;
            this.turnStates = snapTurnStates;
            this.readingPositions = snapReadingPositions;
            this.rowHeights = snapRowHeights;
            throw err;
        }
    }

    async runAsync(source: string, ...params: unknown[]): Promise<any> {
        this.executedSql.push(source);
        const sql = source.replace(/\s+/g, ' ').trim();

        // ACCOUNT_META
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.ACCOUNT_META}`)) {
            const [account_key, cache_epoch, updated_at] = params as [string, number, number];
            this.accountMeta.set(account_key, { account_key, cache_epoch, updated_at });
            return { changes: 1, lastInsertRowId: 1 };
        }

        // MAIN_MESSAGES
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}`)) {
            if (sql.includes('main_seq = ? AND id != ?')) {
                const [acct, sess, seq, id] = params as [string, string, number, string];
                for (const [k, v] of [...this.mainRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess && v.main_seq === seq && v.id !== id) {
                        this.mainRows.delete(k);
                    }
                }
            } else if (sql.includes('main_seq >= ? AND main_seq <= ?')) {
                const [acct, sess, fromSeq, toSeq] = params as [string, string, number, number];
                for (const [k, v] of [...this.mainRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess && v.main_seq >= fromSeq && v.main_seq <= toSeq) {
                        this.mainRows.delete(k);
                    }
                }
            } else if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                for (const [k, v] of [...this.mainRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess) this.mainRows.delete(k);
                }
            } else {
                const [acct] = params as [string];
                for (const [k, v] of [...this.mainRows.entries()]) {
                    if (v.account_key === acct) this.mainRows.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.MAIN_MESSAGES}`)) {
            const [account_key, session_id, id, main_seq, row_revision, change_seq, row_json, updated_at] =
                params as [string, string, string, number, number, string, string, number];
            this.mainRows.set(`${account_key}|${session_id}|${id}`, {
                account_key,
                session_id,
                id,
                main_seq,
                row_revision,
                change_seq,
                row_json,
                updated_at,
            });
            return { changes: 1, lastInsertRowId: 1 };
        }

        // PROCESS_MESSAGES
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}`)) {
            if (sql.includes('process_seq = ? AND id != ?')) {
                const [acct, sess, turn, seq, id] = params as [string, string, string, number, string];
                for (const [k, v] of [...this.procRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess && v.turn_id === turn && v.process_seq === seq && v.id !== id) {
                        this.procRows.delete(k);
                    }
                }
            } else if (sql.includes('process_seq >= ? AND process_seq <= ?')) {
                const [acct, sess, turn, fromSeq, toSeq] = params as [string, string, string, number, number];
                for (const [k, v] of [...this.procRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess && v.turn_id === turn && v.process_seq >= fromSeq && v.process_seq <= toSeq) {
                        this.procRows.delete(k);
                    }
                }
            } else if (sql.includes('turn_id = ?')) {
                const [acct, sess, turn] = params as [string, string, string];
                for (const [k, v] of [...this.procRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess && v.turn_id === turn) this.procRows.delete(k);
                }
            } else if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                for (const [k, v] of [...this.procRows.entries()]) {
                    if (v.account_key === acct && v.session_id === sess) this.procRows.delete(k);
                }
            } else {
                const [acct] = params as [string];
                for (const [k, v] of [...this.procRows.entries()]) {
                    if (v.account_key === acct) this.procRows.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.PROCESS_MESSAGES}`)) {
            const [account_key, session_id, turn_id, id, process_seq, row_revision, change_seq, row_json, updated_at] =
                params as [string, string, string, string, number, number, string, string, number];
            this.procRows.set(`${account_key}|${session_id}|${turn_id}|${id}`, {
                account_key,
                session_id,
                turn_id,
                id,
                process_seq,
                row_revision,
                change_seq,
                row_json,
                updated_at,
            });
            return { changes: 1, lastInsertRowId: 1 };
        }

        // SESSION_STATE
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.SESSION_STATE}`)) {
            if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                this.sessionStates.delete(`${acct}|${sess}`);
            } else {
                const [acct] = params as [string];
                for (const k of [...this.sessionStates.keys()]) {
                    if (k.startsWith(`${acct}|`)) this.sessionStates.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.SESSION_STATE}`)) {
            const [acct, sess, state_json, updated_at] = params as [string, string, string, number];
            this.sessionStates.set(`${acct}|${sess}`, { state_json, updated_at });
            return { changes: 1, lastInsertRowId: 1 };
        }
        if (sql.startsWith(`UPDATE ${V2_SQLITE_TABLES.SESSION_STATE}`)) {
            const [state_json, updated_at, acct, sess] = params as [string, number, string, string];
            this.sessionStates.set(`${acct}|${sess}`, { state_json, updated_at });
            return { changes: 1, lastInsertRowId: 0 };
        }

        // TURN_PROCESS_STATE
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}`)) {
            if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                for (const k of [...this.turnStates.keys()]) {
                    if (k.startsWith(`${acct}|${sess}|`)) this.turnStates.delete(k);
                }
            } else {
                const [acct] = params as [string];
                for (const k of [...this.turnStates.keys()]) {
                    if (k.startsWith(`${acct}|`)) this.turnStates.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}`)) {
            const [acct, sess, turn, state_json, updated_at] = params as [string, string, string, string, number];
            this.turnStates.set(`${acct}|${sess}|${turn}`, { state_json, updated_at });
            return { changes: 1, lastInsertRowId: 1 };
        }
        if (sql.startsWith(`UPDATE ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}`)) {
            const [state_json, updated_at, acct, sess, turn] = params as [string, number, string, string, string];
            this.turnStates.set(`${acct}|${sess}|${turn}`, { state_json, updated_at });
            return { changes: 1, lastInsertRowId: 0 };
        }

        // READING_POSITION
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.READING_POSITION}`)) {
            if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                this.readingPositions.delete(`${acct}|${sess}`);
            } else {
                const [acct] = params as [string];
                for (const k of [...this.readingPositions.keys()]) {
                    if (k.startsWith(`${acct}|`)) this.readingPositions.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.READING_POSITION}`)) {
            const [acct, sess, position_json, saved_at] = params as [string, string, string, number];
            this.readingPositions.set(`${acct}|${sess}`, { position_json, saved_at });
            return { changes: 1, lastInsertRowId: 1 };
        }

        // ROW_HEIGHTS
        if (sql.startsWith(`DELETE FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS}`)) {
            if (sql.includes('full_key = ?')) {
                this.rowHeights.delete(params[0] as string);
            } else if (sql.includes('session_id = ?')) {
                const [acct, sess] = params as [string, string];
                for (const [k, v] of [...this.rowHeights.entries()]) {
                    if (v.account_key === acct && v.session_id === sess) this.rowHeights.delete(k);
                }
            } else {
                const [acct] = params as [string];
                for (const [k, v] of [...this.rowHeights.entries()]) {
                    if (v.account_key === acct) this.rowHeights.delete(k);
                }
            }
            return { changes: 1, lastInsertRowId: 0 };
        }
        if (sql.startsWith(`INSERT INTO ${V2_SQLITE_TABLES.ROW_HEIGHTS}`)) {
            const [full_key, account_key, session_id, layout_signature, height, measured_at] =
                params as [string, string, string, string, number, number];
            this.rowHeights.set(full_key, {
                full_key,
                account_key,
                session_id,
                layout_signature,
                height,
                measured_at,
            });
            return { changes: 1, lastInsertRowId: 1 };
        }

        throw new Error(`Unhandled SQL runAsync: ${sql}`);
    }

    async getFirstAsync<T>(source: string, ...params: unknown[]): Promise<T | null> {
        const rows = await this.getAllAsync<T>(source, ...params);
        return rows[0] ?? null;
    }

    async getAllAsync<T>(source: string, ...params: unknown[]): Promise<T[]> {
        this.executedSql.push(source);
        const sql = source.replace(/\s+/g, ' ').trim();

        if (sql.includes(`FROM ${V2_SQLITE_TABLES.ACCOUNT_META}`)) {
            const row = this.accountMeta.get(params[0] as string);
            return (row ? [row] : []) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.MAIN_MESSAGES}`)) {
            const isDesc = sql.includes('ORDER BY main_seq DESC');
            const hasLimit = sql.includes('LIMIT ?') || sql.includes('LIMIT 1');
            const limitVal = sql.includes('LIMIT ?')
                ? (params[params.length - 1] as number)
                : sql.includes('LIMIT 1')
                  ? 1
                  : Number.POSITIVE_INFINITY;

            let rows: Array<ReturnType<typeof this.mainRows.get> & object>;
            if (sql.includes('AND id = ?')) {
                const [acct, sess, id] = params as [string, string, string];
                const row = this.mainRows.get(`${acct}|${sess}|${id}`);
                return (row ? [row] : []) as T[];
            } else if (sql.includes('main_seq >= ? AND main_seq <= ?')) {
                const [acct, sess, fromSeq, toSeq] = params as [string, string, number, number];
                rows = [...this.mainRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.main_seq >= fromSeq &&
                        r.main_seq <= toSeq,
                );
            } else if (sql.includes('main_seq > ? AND main_seq <= ?')) {
                const [acct, sess, afterSeq, toSeq] = params as [string, string, number, number];
                rows = [...this.mainRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.main_seq > afterSeq &&
                        r.main_seq <= toSeq,
                );
            } else if (sql.includes('main_seq >= ? AND main_seq < ?')) {
                const [acct, sess, fromSeq, beforeSeq] = params as [string, string, number, number];
                rows = [...this.mainRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.main_seq >= fromSeq &&
                        r.main_seq < beforeSeq,
                );
            } else {
                const [acct, sess] = params as [string, string];
                rows = [...this.mainRows.values()].filter(
                    (r) => r.account_key === acct && r.session_id === sess,
                );
            }
            rows.sort((a, b) => (isDesc ? b.main_seq - a.main_seq : a.main_seq - b.main_seq));
            return (hasLimit ? rows.slice(0, limitVal) : rows) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.PROCESS_MESSAGES}`)) {
            const isDesc = sql.includes('ORDER BY process_seq DESC');
            const hasLimit = sql.includes('LIMIT ?');
            const limitVal = hasLimit
                ? (params[params.length - 1] as number)
                : Number.POSITIVE_INFINITY;

            let rows: Array<ReturnType<typeof this.procRows.get> & object>;
            if (sql.includes('AND id = ?')) {
                const [acct, sess, turn, id] = params as [string, string, string, string];
                const row = this.procRows.get(`${acct}|${sess}|${turn}|${id}`);
                return (row ? [row] : []) as T[];
            } else if (sql.includes('process_seq >= ? AND process_seq <= ?')) {
                const [acct, sess, turn, fromSeq, toSeq] = params as [
                    string,
                    string,
                    string,
                    number,
                    number,
                ];
                rows = [...this.procRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.turn_id === turn &&
                        r.process_seq >= fromSeq &&
                        r.process_seq <= toSeq,
                );
            } else if (sql.includes('AND process_seq < ?')) {
                const [acct, sess, turn, beforeSeq] = params as [string, string, string, number];
                rows = [...this.procRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.turn_id === turn &&
                        r.process_seq < beforeSeq,
                );
            } else if (sql.includes('AND process_seq > ?')) {
                const [acct, sess, turn, afterSeq] = params as [string, string, string, number];
                rows = [...this.procRows.values()].filter(
                    (r) =>
                        r.account_key === acct &&
                        r.session_id === sess &&
                        r.turn_id === turn &&
                        r.process_seq > afterSeq,
                );
            } else {
                const [acct, sess, turn] = params as [string, string, string];
                rows = [...this.procRows.values()].filter(
                    (r) => r.account_key === acct && r.session_id === sess && r.turn_id === turn,
                );
            }
            rows.sort((a, b) =>
                isDesc ? b.process_seq - a.process_seq : a.process_seq - b.process_seq,
            );
            return (hasLimit ? rows.slice(0, limitVal) : rows) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.SESSION_STATE}`)) {
            const [acct, sess] = params as [string, string];
            const row = this.sessionStates.get(`${acct}|${sess}`);
            return (row ? [row] : []) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.TURN_PROCESS_STATE}`)) {
            if (sql.includes('turn_id = ?')) {
                const [acct, sess, turn] = params as [string, string, string];
                const row = this.turnStates.get(`${acct}|${sess}|${turn}`);
                return (row ? [row] : []) as T[];
            }
            const [acct, sess] = params as [string, string];
            const prefix = `${acct}|${sess}|`;
            return [...this.turnStates.entries()]
                .filter(([k]) => k.startsWith(prefix))
                .map(([, v]) => v) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.READING_POSITION}`)) {
            const [acct, sess] = params as [string, string];
            const row = this.readingPositions.get(`${acct}|${sess}`);
            return (row ? [row] : []) as T[];
        }
        if (sql.includes(`FROM ${V2_SQLITE_TABLES.ROW_HEIGHTS}`)) {
            if (sql.includes('full_key IN')) {
                const keys = params as string[];
                return keys
                    .map((k) => this.rowHeights.get(k))
                    .filter((r): r is NonNullable<typeof r> => Boolean(r)) as T[];
            }
            if (sql.includes('layout_signature = ?')) {
                const [acct, sess, sig] = params as [string, string, string];
                return [...this.rowHeights.values()].filter(
                    (r) => r.account_key === acct && r.session_id === sess && r.layout_signature === sig,
                ) as T[];
            }
            const [acct, sess] = params as [string, string];
            return [...this.rowHeights.values()]
                .filter((r) => r.account_key === acct && r.session_id === sess)
                .sort((a, b) => b.measured_at - a.measured_at) as T[];
        }

        throw new Error(`Unhandled SQL getAllAsync: ${sql}`);
    }
}

// ============================================================================
// 1. Shared Semantic Parity Suite Across Memory, IndexedDB, and SQLite
// ============================================================================

let idbCounter = 0;

const backends: Array<{ name: string; createRepo: () => ChatV2Repository }> = [
    {
        name: 'InMemoryChatV2Repository',
        createRepo: () => new InMemoryChatV2Repository(),
    },
    {
        name: 'IndexedDBChatV2Repository (fake-indexeddb)',
        createRepo: () =>
            new IndexedDBChatV2Repository({
                dbName: `happy-chat-v2-test-${++idbCounter}-${Date.now()}`,
            }),
    },
    {
        name: 'SQLiteChatV2Repository (SQLite executor harness)',
        createRepo: () => {
            const fakeDb = new FakeSQLiteV2Database();
            return new SQLiteChatV2Repository({
                openDatabase: async () => fakeDb,
            });
        },
    },
];

describe.each(backends)('ChatV2Repository semantic parity: $name', ({ createRepo }) => {
    let repo: ChatV2Repository;

    beforeEach(() => {
        repo = createRepo();
    });

    it('commits main rows + CoverageRange[] atomically without bridging gaps (INV-09)', async () => {
        const epoch = await repo.getCacheEpoch('acct_1');
        expect(epoch).toBe(1);

        // Island 1: [1..5]
        const res1 = await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            rows: [1, 2, 3, 4, 5].map((s) => makeMainRow(s)),
            statePatch: {
                incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '5' },
                latestMainSeq: 15,
                totalReadable: 15,
            },
        });
        expect(res1.committed).toBe(true);

        // Island 2: [10..15] (gap at 6..9 MUST NOT be bridged!)
        const res2 = await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            rows: [10, 11, 12, 13, 14, 15].map((s) => makeMainRow(s)),
            statePatch: {
                incomingCoverage: { coveredFromSeq: 10, coveredToSeq: 15, snapshotChangeSeq: '15' },
                latestMainSeq: 15,
                totalReadable: 15,
            },
        });
        expect(res2.committed).toBe(true);
        if (res2.committed) {
            expect(res2.value.mainCoverageRanges).toEqual([
                { coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '5' },
                { coveredFromSeq: 10, coveredToSeq: 15, snapshotChangeSeq: '15' },
            ]);
        }

        // Anchor inside gap [6..9] returns empty & null coverage
        const gapPage = await repo.getMainRowsAroundSeq('acct_1', 'sess_1', 7, 10);
        expect(gapPage.coverageRange).toBeNull();
        expect(gapPage.rows).toEqual([]);

        // Anchor inside Island 1 returns ONLY rows from Island 1
        const island1Page = await repo.getMainRowsAroundSeq('acct_1', 'sess_1', 3, 20);
        expect(island1Page.rows.map((r) => r.mainSeq)).toEqual([1, 2, 3, 4, 5]);
        expect(island1Page.coverageRange?.coveredToSeq).toBe(5);

        // Latest rows come strictly from Island 2
        const latestPage = await repo.getLatestMainRows('acct_1', 'sess_1', 3);
        expect(latestPage.rows.map((r) => r.mainSeq)).toEqual([13, 14, 15]);
        expect(latestPage.hasMoreOlderInCoverage).toBe(true);
    });

    it('evicts main rows and shrinks/splits CoverageRange[] in the same atomic transaction', async () => {
        const epoch = await repo.getCacheEpoch('acct_1');
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            rows: [1, 2, 3, 4, 5, 6, 7, 8].map((s) => makeMainRow(s)),
            statePatch: {
                incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 8, snapshotChangeSeq: '8' },
            },
        });

        const evicted = await repo.evictMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            evictFromSeq: 3,
            evictToSeq: 5,
        });
        expect(evicted.committed).toBe(true);
        if (evicted.committed) {
            expect(evicted.value.evictedCount).toBe(3);
            expect(evicted.value.state?.mainCoverageRanges).toEqual([
                { coveredFromSeq: 1, coveredToSeq: 2, snapshotChangeSeq: '8' },
                { coveredFromSeq: 6, coveredToSeq: 8, snapshotChangeSeq: '8' },
            ]);
        }
        const remaining = await repo.getAllMainRows('acct_1', 'sess_1');
        expect(remaining.map((r) => r.mainSeq)).toEqual([1, 2, 6, 7, 8]);
    });

    it('protects newer persisted rowRevision from older overwrite unless forceOverwrite=true', async () => {
        const epoch = await repo.getCacheEpoch('acct_1');
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            rows: [
                makeMainRow(1, {
                    rowRevision: 3,
                    changeSeq: '10',
                    content: { t: 'encrypted', c: 'rev3' },
                }),
            ],
        });

        // Stale rev1 write must NOT clobber rev3
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch,
            rows: [
                makeMainRow(1, {
                    rowRevision: 1,
                    changeSeq: '5',
                    content: { t: 'encrypted', c: 'rev1_stale' },
                }),
            ],
        });
        const row = await repo.getMainRowById('acct_1', 'sess_1', 'm_1');
        expect(row?.rowRevision).toBe(3);
        expect(row?.content.c).toBe('rev3');
    });

    it('persists symmetric process rows, ProcessCoverageRange[], eviction, and reset', async () => {
        const epoch = await repo.getCacheEpoch('acct_1');
        const res = await repo.upsertProcessRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            turnId: 'turn_1',
            expectedCacheEpoch: epoch,
            rows: [1, 2, 3, 4].map((s) => makeProcessRow('turn_1', s)),
            statePatch: {
                incomingCoverage: {
                    coveredFromProcessSeq: 1,
                    coveredToProcessSeq: 4,
                    snapshotProcessChangeSeq: '4',
                },
                appliedChangeCursor: '4',
                latestProcessSeq: 4,
                oldestProcessSeq: 1,
                hasInitializedCursor: true,
            },
        });
        expect(res.committed).toBe(true);

        const evicted = await repo.evictProcessRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            turnId: 'turn_1',
            expectedCacheEpoch: epoch,
            evictFromProcessSeq: 1,
            evictToProcessSeq: 2,
        });
        expect(evicted.committed).toBe(true);
        if (evicted.committed) {
            expect(evicted.value.evictedCount).toBe(2);
            expect(evicted.value.state?.coverageRanges).toEqual([
                {
                    coveredFromProcessSeq: 3,
                    coveredToProcessSeq: 4,
                    snapshotProcessChangeSeq: '4',
                },
            ]);
        }

        const rows = await repo.getProcessRows('acct_1', 'sess_1', 'turn_1');
        expect(rows.map((r) => r.processSeq)).toEqual([3, 4]);

        // Reset process cache atomically
        const reset = await repo.resetTurnProcessCacheAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            turnId: 'turn_1',
            expectedCacheEpoch: epoch,
            resetState: 'ready',
            snapshotRows: [makeProcessRow('turn_1', 10)],
            statePatch: {
                coverageRanges: [
                    {
                        coveredFromProcessSeq: 10,
                        coveredToProcessSeq: 10,
                        snapshotProcessChangeSeq: '20',
                    },
                ],
                appliedChangeCursor: '20',
            },
        });
        expect(reset.committed).toBe(true);
        const afterReset = await repo.getProcessRows('acct_1', 'sess_1', 'turn_1');
        expect(afterReset.map((r) => r.processSeq)).toEqual([10]);
    });

    it('isolates row heights by full layout signature and prunes oldest entries', async () => {
        const epoch = await repo.getCacheEpoch('acct_1');
        const kIos = makeHeightKey('m_1', { platform: 'ios', effectiveWidth: 390, fontScale: 1 });
        const kIosLargeFont = makeHeightKey('m_1', {
            platform: 'ios',
            effectiveWidth: 390,
            fontScale: 1.3,
        });
        const kWeb = makeHeightKey('m_1', { platform: 'web', effectiveWidth: 800, fontScale: 1 });
        const kRev2 = makeHeightKey('m_1', {
            platform: 'ios',
            effectiveWidth: 390,
            fontScale: 1,
            rowRevision: 2,
        });

        const saved = await repo.upsertRowHeights(
            [
                { key: kIos, height: 84, measuredAt: 100 },
                { key: kIosLargeFont, height: 112, measuredAt: 200 },
                { key: kWeb, height: 64, measuredAt: 300 },
                { key: kRev2, height: 96, measuredAt: 400 },
            ],
            epoch,
        );
        expect(saved.committed).toBe(true);

        const iosHeights = await repo.getSessionRowHeights('acct_1', 'sess_1', {
            effectiveWidth: 390,
            fontScale: 1,
            rendererVersion: 'v2.1',
            layoutMode: 'default',
            platform: 'ios',
        });
        expect(iosHeights.get(formatRowHeightCacheKey(kIos))).toBe(84);
        expect(iosHeights.get(formatRowHeightCacheKey(kRev2))).toBe(96);
        expect(iosHeights.has(formatRowHeightCacheKey(kIosLargeFont))).toBe(false);
        expect(iosHeights.has(formatRowHeightCacheKey(kWeb))).toBe(false);

        const pruned = await repo.pruneRowHeightsForSession('acct_1', 'sess_1', 2, epoch);
        expect(pruned.committed).toBe(true);
        if (pruned.committed) {
            expect(pruned.value).toBe(2);
        }
        const remaining = await repo.getRowHeights([kIos, kIosLargeFont, kWeb, kRev2]);
        expect(remaining.size).toBe(2);
        expect(remaining.get(formatRowHeightCacheKey(kWeb))).toBe(64);
        expect(remaining.get(formatRowHeightCacheKey(kRev2))).toBe(96);
    });

    it('enforces persistent cacheEpoch barrier and rejects stale writes across all tables (INV-12)', async () => {
        const epoch1 = await repo.getCacheEpoch('acct_1');
        const otherEpoch = await repo.getCacheEpoch('acct_2');

        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch1,
            rows: [makeMainRow(1)],
        });
        await repo.upsertMainRowsAtomic({
            accountKey: 'acct_2',
            sessionId: 'sess_1',
            expectedCacheEpoch: otherEpoch,
            rows: [makeMainRow(1)],
        });

        const pos: ReadingPosition = {
            anchorMainId: 'm_1',
            anchorMainSeq: 1,
            offsetFromVisibleTop: 12,
            latestSeqAtSave: 1,
            wasAtBottom: true,
            layoutSignature: 'w390:fs1:rv1:lmdefault:pios',
            savedAt: 1000,
        };
        await repo.saveReadingPosition('acct_1', 'sess_1', pos, epoch1);
        await repo.upsertRowHeights([{ key: makeHeightKey('m_1'), height: 80 }], epoch1);

        const notified: CacheEpoch[] = [];
        const unsub = repo.subscribeCacheEpoch('acct_1', (e) => notified.push(e));

        const epoch2 = await repo.clearAllWithEpochBarrier('acct_1');
        expect(epoch2).toBe(epoch1 + 1);
        expect(notified).toEqual([epoch2]);

        // acct_1 wiped completely; acct_2 untouched!
        expect(await repo.getAllMainRows('acct_1', 'sess_1')).toEqual([]);
        expect(await repo.getSessionState('acct_1', 'sess_1')).toBeNull();
        expect(await repo.getReadingPosition('acct_1', 'sess_1')).toBeNull();
        expect((await repo.getRowHeights([makeHeightKey('m_1')])).size).toBe(0);
        expect((await repo.getAllMainRows('acct_2', 'sess_1')).length).toBe(1);

        // Stale epoch1 writes MUST be rejected transactionally!
        const staleMain = await repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch1,
            rows: [makeMainRow(2)],
        });
        expect(staleMain).toEqual({
            committed: false,
            reason: 'stale_cache_epoch',
            currentEpoch: epoch2,
        });

        const stalePos = await repo.saveReadingPosition('acct_1', 'sess_1', pos, epoch1);
        expect(stalePos.committed).toBe(false);

        const staleHeight = await repo.upsertRowHeights(
            [{ key: makeHeightKey('m_1'), height: 99 }],
            epoch1,
        );
        expect(staleHeight.committed).toBe(false);

        // Verify zero resurrection!
        expect(await repo.getAllMainRows('acct_1', 'sess_1')).toEqual([]);
        expect(await repo.getReadingPosition('acct_1', 'sess_1')).toBeNull();

        unsub();
    });
});

// ============================================================================
// 2. Web Multi-Tab BroadcastChannel + Storage Event Cross-Tab Clear Cache Test
// ============================================================================

describe('IndexedDBChatV2Repository multi-tab cross-tab cacheEpoch sync', () => {
    it('propagates cacheEpoch via BroadcastChannel and blocks stale Tab A writes inside IDB transaction', async () => {
        const dbName = `happy-chat-v2-multitab-${Date.now()}`;
        const peers: Array<BroadcastChannelLike> = [];

        const createChannel = (): BroadcastChannelLike => {
            const ch: BroadcastChannelLike = {
                onmessage: null,
                postMessage(msg: unknown) {
                    for (const peer of peers) {
                        if (peer !== ch) {
                            peer.onmessage?.({ data: msg });
                        }
                    }
                },
                close() {
                    const idx = peers.indexOf(ch);
                    if (idx !== -1) peers.splice(idx, 1);
                },
            };
            peers.push(ch);
            return ch;
        };

        const storageMap = new Map<string, string>();
        const storageListeners = new Set<
            (ev: { key: string | null; newValue: string | null }) => void
        >();
        const sharedStorage: StorageLike = {
            getItem: (k) => storageMap.get(k) ?? null,
            setItem: (k, v) => {
                storageMap.set(k, v);
                for (const cb of storageListeners) {
                    cb({ key: k, newValue: v });
                }
            },
        };
        const storageTarget: StorageEventTargetLike = {
            addEventListener: (_type, cb) => storageListeners.add(cb),
            removeEventListener: (_type, cb) => storageListeners.delete(cb),
        };

        const tabA = new IndexedDBChatV2Repository({
            dbName,
            createBroadcastChannel: createChannel,
            storage: sharedStorage,
            storageEventTarget: storageTarget,
        });
        const tabB = new IndexedDBChatV2Repository({
            dbName,
            createBroadcastChannel: createChannel,
            storage: sharedStorage,
            storageEventTarget: storageTarget,
        });

        try {
            const epochA = await tabA.getCacheEpoch('acct_web');
            await tabA.upsertMainRowsAtomic({
                accountKey: 'acct_web',
                sessionId: 'sess_1',
                expectedCacheEpoch: epochA,
                rows: [makeMainRow(1), makeMainRow(2)],
                statePatch: {
                    incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 2, snapshotChangeSeq: '2' },
                },
            });

            const tabAObservedEpochs: CacheEpoch[] = [];
            tabA.subscribeCacheEpoch('acct_web', (e) => tabAObservedEpochs.push(e));

            // Tab B clears cache
            const newEpoch = await tabB.clearAllWithEpochBarrier('acct_web');
            expect(newEpoch).toBe(2);
            expect(tabAObservedEpochs).toContain(2);

            // Tab A tries to commit an in-flight write with old epochA=1 -> rejected inside IDB transaction!
            const staleWrite = await tabA.upsertMainRowsAtomic({
                accountKey: 'acct_web',
                sessionId: 'sess_1',
                expectedCacheEpoch: epochA,
                rows: [makeMainRow(3)],
            });
            expect(staleWrite).toEqual({
                committed: false,
                reason: 'stale_cache_epoch',
                currentEpoch: 2,
            });
            expect(await tabB.getAllMainRows('acct_web', 'sess_1')).toEqual([]);
        } finally {
            tabA.dispose();
            tabB.dispose();
        }
    });

    it('uses strictly isolated v2 object store names distinct from v1', () => {
        for (const name of Object.values(V2_IDB_STORES)) {
            expect(name.startsWith('v2_')).toBe(true);
        }
    });
});

// ============================================================================
// 3. Native SQLite Hardening (WAL, Exclusive Txn, Retry Open, Queue Timeout, Barrier)
// ============================================================================

describe('SQLiteChatV2Repository native hardening', () => {
    it('uses strictly isolated v2 database and table names (never touches v1)', () => {
        expect(V2_SQLITE_DATABASE_NAME).toBe('happy-chat-v2-cache.db');
        for (const tbl of Object.values(V2_SQLITE_TABLES)) {
            expect(tbl.startsWith('v2_')).toBe(true);
        }
    });

    it('retries opening database if initial open fails and configures WAL + busy_timeout', async () => {
        const fakeDb = new FakeSQLiteV2Database();
        const openDatabase = vi
            .fn<(name: string) => Promise<SQLiteDatabaseLike>>()
            .mockRejectedValueOnce(new Error('SQLITE_BUSY on open'))
            .mockResolvedValueOnce(fakeDb);

        const repo = new SQLiteChatV2Repository({ openDatabase });
        await expect(repo.getCacheEpoch('acct_1')).rejects.toThrow('SQLITE_BUSY on open');

        const epoch = await repo.getCacheEpoch('acct_1');
        expect(epoch).toBe(1);
        expect(openDatabase).toHaveBeenCalledTimes(2);
        expect(fakeDb.executedSql[0]).toContain('PRAGMA journal_mode = WAL');
        expect(fakeDb.executedSql[0]).toContain('PRAGMA busy_timeout = 5000');
    });

    it('unblocks writeQueue via timeout if a native exclusive write hangs', async () => {
        vi.useFakeTimers();
        try {
            const fakeDb = new FakeSQLiteV2Database();
            const originalWithExclusive = fakeDb.withExclusiveTransactionAsync.bind(fakeDb);
            let callNum = 0;
            fakeDb.withExclusiveTransactionAsync = async (task) => {
                callNum += 1;
                if (callNum === 1) {
                    return new Promise<void>(() => {}); // hung native write
                }
                return originalWithExclusive(task);
            };

            const repo = new SQLiteChatV2Repository({
                openDatabase: async () => fakeDb,
                writeTimeoutMs: 1_000,
            });

            const first = repo.clearSession('acct_1', 'sess_hung');
            const firstExpect = expect(first).rejects.toThrow(/timed out/);
            const second = repo.clearAllWithEpochBarrier('acct_1');

            await vi.advanceTimersByTimeAsync(1_000);
            await firstExpect;
            await expect(second).resolves.toBe(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('enforces strict happens-before write-queue barrier on clearAllWithEpochBarrier()', async () => {
        const fakeDb = new FakeSQLiteV2Database();
        const events: string[] = [];
        let releaseFirstWrite!: () => void;
        let markFirstWriteStarted!: () => void;
        const firstWriteStarted = new Promise<void>((r) => {
            markFirstWriteStarted = r;
        });

        const origWithExclusive = fakeDb.withExclusiveTransactionAsync.bind(fakeDb);
        let txnIdx = 0;
        fakeDb.withExclusiveTransactionAsync = async (task) => {
            txnIdx += 1;
            const currentIdx = txnIdx;
            if (currentIdx === 1) {
                events.push('write1:start');
                const gate = new Promise<void>((r) => {
                    releaseFirstWrite = r;
                });
                markFirstWriteStarted();
                await gate;
                await origWithExclusive(task);
                events.push('write1:end');
                return;
            }
            events.push(`txn${currentIdx}:start`);
            await origWithExclusive(task);
            events.push(`txn${currentIdx}:end`);
        };

        const repo = new SQLiteChatV2Repository({ openDatabase: async () => fakeDb });
        const epoch1 = await repo.getCacheEpoch('acct_1');

        const pWrite1 = repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch1,
            rows: [makeMainRow(1)],
        });
        const pClear = repo.clearAllWithEpochBarrier('acct_1');
        const pStaleWriteAfterClear = repo.upsertMainRowsAtomic({
            accountKey: 'acct_1',
            sessionId: 'sess_1',
            expectedCacheEpoch: epoch1,
            rows: [makeMainRow(2)],
        });

        await firstWriteStarted;
        releaseFirstWrite();

        const [r1, nextEpoch, rStale] = await Promise.all([pWrite1, pClear, pStaleWriteAfterClear]);
        expect(r1.committed).toBe(true);
        expect(nextEpoch).toBe(2);
        expect(rStale).toEqual({
            committed: false,
            reason: 'stale_cache_epoch',
            currentEpoch: 2,
        });
        // Strict queue ordering: write1 finishes BEFORE clear barrier starts; stale write sees epoch 2!
        expect(events).toEqual([
            'write1:start',
            'write1:end',
            'txn2:start',
            'txn2:end',
            'txn3:start',
            'txn3:end',
        ]);
        expect(await repo.getAllMainRows('acct_1', 'sess_1')).toEqual([]);
    });

    it('R12: timed-out SQLite clearAllWithEpochBarrier waking up later rolls back and NEVER deletes newly committed rows', async () => {
        vi.useFakeTimers();
        try {
            const fakeDb = new FakeSQLiteV2Database();
            const origWithExclusive = fakeDb.withExclusiveTransactionAsync.bind(fakeDb);
            let releaseHungClear!: () => void;
            let clearEnteredLock!: () => void;
            const clearStarted = new Promise<void>((r) => {
                clearEnteredLock = r;
            });

            let txnNum = 0;
            fakeDb.withExclusiveTransactionAsync = async (task) => {
                txnNum += 1;
                if (txnNum === 1) {
                    // Simulate clearAllWithEpochBarrier hanging BEFORE acquiring exclusive lock,
                    // then waking up AFTER timeout & after a second write already committed!
                    clearEnteredLock();
                    await new Promise<void>((r) => {
                        releaseHungClear = r;
                    });
                    return origWithExclusive(task);
                }
                return origWithExclusive(task);
            };

            const repo = new SQLiteChatV2Repository({
                openDatabase: async () => fakeDb,
                writeTimeoutMs: 30,
            });

            // 1. Start clearAllWithEpochBarrier that hangs
            const hungClear = repo.clearAllWithEpochBarrier('acct_r12');
            const hungExpect = expect(hungClear).rejects.toThrow(/timed out/);
            await clearStarted;

            // 2. Advance past timeout (30ms)
            await vi.advanceTimersByTimeAsync(35);
            await hungExpect;

            // 3. Subsequent normal write commits two rows under epoch 1
            const writeRes = await repo.upsertMainRowsAtomic({
                accountKey: 'acct_r12',
                sessionId: 'sess_r12',
                expectedCacheEpoch: 1,
                rows: [makeMainRow(1), makeMainRow(2)],
                statePatch: {
                    incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 2, snapshotChangeSeq: '2' },
                    appliedChangeCursor: '2',
                    latestMainSeq: 2,
                    totalReadable: 2,
                },
            });
            expect(writeRes.committed).toBe(true);

            // 4. Release the late-waking timed-out clear transaction!
            releaseHungClear();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();

            // 5. MUST have rolled back — epoch is STILL 1 and both newly committed rows survive!
            expect(await repo.getCacheEpoch('acct_r12')).toBe(1);
            expect((await repo.getAllMainRows('acct_r12', 'sess_r12')).map((r) => r.mainSeq)).toEqual([
                1, 2,
            ]);
        } finally {
            vi.useRealTimers();
        }
    });
});

// ============================================================================
// 4. P0-6 (R10 / R11) & P1-4 Hardening Regression Suites
// ============================================================================

describe('P0-6 (R10/R11): Three-backend mid-batch rollback & same-epoch multi-instance arbitration', () => {
    const r10Factories: Array<{
        name: string;
        createFailing: (nowFn: () => number) => ChatV2Repository;
    }> = [
        {
            name: 'InMemoryChatV2Repository',
            createFailing: (nowFn) => new InMemoryChatV2Repository({ now: nowFn }),
        },
        {
            name: 'IndexedDBChatV2Repository',
            createFailing: (nowFn) =>
                new IndexedDBChatV2Repository({
                    dbName: `happy-chat-v2-r10-${++idbCounter}-${Date.now()}`,
                    now: nowFn,
                }),
        },
        {
            name: 'SQLiteChatV2Repository',
            createFailing: (nowFn) => {
                const fakeDb = new FakeSQLiteV2Database();
                return new SQLiteChatV2Repository({
                    openDatabase: async () => fakeDb,
                    now: nowFn,
                });
            },
        },
    ];

    it.each(r10Factories)(
        'R10 ($name): rolls back ALL rows cleanly when now() throws or 2nd row is unserializable',
        async ({ createFailing }) => {
            // Case A: now() throws AFTER rows were written inside transaction
            const repoA = createFailing(() => {
                throw new Error('Injected mid-transaction now() crash');
            });
            await expect(
                repoA.upsertMainRowsAtomic({
                    accountKey: 'acct_r10',
                    sessionId: 'sess_r10',
                    expectedCacheEpoch: 1,
                    rows: [makeMainRow(1), makeMainRow(2)],
                }),
            ).rejects.toThrow('Injected mid-transaction now() crash');

            expect(await repoA.getAllMainRows('acct_r10', 'sess_r10')).toEqual([]);
            expect(await repoA.getSessionState('acct_r10', 'sess_r10')).toBeNull();

            // Case B: 2nd row has circular reference (fails serialization mid-batch)
            const repoB = createFailing(() => Date.now());
            const badRow = makeMainRow(2) as unknown as Record<string, unknown>;
            badRow.selfCycle = badRow;
            await expect(
                repoB.upsertMainRowsAtomic({
                    accountKey: 'acct_r10',
                    sessionId: 'sess_r10',
                    expectedCacheEpoch: 1,
                    rows: [makeMainRow(1), badRow as unknown as SessionMainMessageV2],
                }),
            ).rejects.toThrow();

            expect(await repoB.getAllMainRows('acct_r10', 'sess_r10')).toEqual([]);
            expect(await repoB.getSessionState('acct_r10', 'sess_r10')).toBeNull();
        },
    );

    it('R11 (dual independent IndexedDB & SQLite instances): concurrent same-epoch stale writes & reset CAS never regress cursor, coverage, or state', async () => {
        // 1. Two truly independent IndexedDBChatV2Repository instances sharing the SAME database name!
        const sharedDbName = `v2_r11_dual_idb_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const idbA = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const idbB = new IndexedDBChatV2Repository({ dbName: sharedDbName });
        const epoch = await idbA.getCacheEpoch('acct_r11_idb');

        const [resNew, resStale] = await Promise.all([
            idbA.upsertMainRowsAtomic({
                accountKey: 'acct_r11_idb',
                sessionId: 'sess_r11',
                expectedCacheEpoch: epoch,
                rows: [1, 2, 3, 4, 5].map((s) => makeMainRow(s)),
                statePatch: {
                    incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '5' },
                    appliedChangeCursor: '5',
                    observedHighWatermark: '5',
                    sessionWatermarkChangeSeq: '5',
                    latestMainSeq: 5,
                    totalReadable: 5,
                    hasInitializedMainCursor: true,
                },
            }),
            idbB.upsertMainRowsAtomic({
                accountKey: 'acct_r11_idb',
                sessionId: 'sess_r11',
                expectedCacheEpoch: epoch,
                rows: [1, 2].map((s) => makeMainRow(s)),
                statePatch: {
                    mainCoverageRanges: [{ coveredFromSeq: 1, coveredToSeq: 2, snapshotChangeSeq: '2' }],
                    appliedChangeCursor: '2',
                    observedHighWatermark: '2',
                    sessionWatermarkChangeSeq: '2',
                    latestMainSeq: 2,
                    totalReadable: 2,
                },
            }),
        ]);
        expect(resNew.committed).toBe(true);
        expect(resStale.committed).toBe(true);

        // Both instances observe non-regressed durable state!
        for (const inst of [idbA, idbB]) {
            const persisted = await inst.getSessionState('acct_r11_idb', 'sess_r11');
            expect(persisted?.appliedChangeCursor).toBe('5');
            expect(persisted?.observedHighWatermark).toBe('5');
            expect(persisted?.latestMainSeq).toBe(5);
            expect(persisted?.totalReadable).toBe(5);
            expect(persisted?.mainCoverageRanges).toEqual([
                { coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '5' },
            ]);
            expect(await inst.getAllMainRows('acct_r11_idb', 'sess_r11')).toHaveLength(5);
        }

        // Verify reset `expectedStateVersion` CAS conflict between the two independent instances!
        const recA = await idbA.resetSessionMainCacheAtomic({
            accountKey: 'acct_r11_idb',
            sessionId: 'sess_r11',
            expectedCacheEpoch: epoch,
            resetState: 'recovering',
        });
        expect(recA.committed).toBe(true);
        if (!recA.committed) throw new Error('expected commit');
        const verA = recA.value.stateVersion;

        // Instance B starts and completes a newer reset -> bumps stateVersion past verA!
        const recB = await idbB.resetSessionMainCacheAtomic({
            accountKey: 'acct_r11_idb',
            sessionId: 'sess_r11',
            expectedCacheEpoch: epoch,
            resetState: 'ready',
            snapshotRows: [makeMainRow(2, { rowRevision: 2, changeSeq: '12', content: { t: 'encrypted', c: 'withdrawn' } })],
            statePatch: { appliedChangeCursor: '12', observedHighWatermark: '12', latestMainSeq: 12, totalReadable: 12 },
        });
        expect(recB.committed).toBe(true);

        // Instance A tries to commit its stale snapshot using its old expectedStateVersion -> REJECTED!
        const staleResetA = await idbA.resetSessionMainCacheAtomic({
            accountKey: 'acct_r11_idb',
            sessionId: 'sess_r11',
            expectedCacheEpoch: epoch,
            expectedStateVersion: verA,
            resetState: 'ready',
            snapshotRows: [makeMainRow(2, { rowRevision: 1, changeSeq: '11', content: { t: 'encrypted', c: 'orig2' } })],
            statePatch: { appliedChangeCursor: '11', observedHighWatermark: '11', latestMainSeq: 11, totalReadable: 11 },
        });
        expect(staleResetA).toEqual({
            committed: false,
            reason: 'state_version_conflict',
            currentEpoch: epoch,
        });
        expect((await idbA.getMainRowById('acct_r11_idb', 'sess_r11', 'm_2'))?.content.c).toBe(
            'withdrawn',
        );
        expect((await idbA.getSessionState('acct_r11_idb', 'sess_r11'))?.appliedChangeCursor).toBe(
            '12',
        );

        idbA.dispose();
        idbB.dispose();

        // 2. Two independent SQLiteChatV2Repository instances sharing the SAME database handle!
        const sharedFakeDb = new FakeSQLiteV2Database();
        const sqlA = new SQLiteChatV2Repository({ openDatabase: async () => sharedFakeDb });
        const sqlB = new SQLiteChatV2Repository({ openDatabase: async () => sharedFakeDb });
        await sqlA.upsertMainRowsAtomic({
            accountKey: 'acct_r11_sql',
            sessionId: 'sess_r11',
            expectedCacheEpoch: 1,
            rows: [1, 2, 3, 4, 5].map((s) => makeMainRow(s)),
            statePatch: {
                incomingCoverage: { coveredFromSeq: 1, coveredToSeq: 5, snapshotChangeSeq: '5' },
                appliedChangeCursor: '5',
                observedHighWatermark: '5',
                sessionWatermarkChangeSeq: '5',
                latestMainSeq: 5,
                totalReadable: 5,
                hasInitializedMainCursor: true,
            },
        });
        await sqlB.upsertMainRowsAtomic({
            accountKey: 'acct_r11_sql',
            sessionId: 'sess_r11',
            expectedCacheEpoch: 1,
            rows: [1, 2].map((s) => makeMainRow(s)),
            statePatch: {
                mainCoverageRanges: [{ coveredFromSeq: 1, coveredToSeq: 2, snapshotChangeSeq: '2' }],
                appliedChangeCursor: '2',
                observedHighWatermark: '2',
                sessionWatermarkChangeSeq: '2',
                latestMainSeq: 2,
                totalReadable: 2,
            },
        });
        const sqlState = await sqlB.getSessionState('acct_r11_sql', 'sess_r11');
        expect(sqlState?.appliedChangeCursor).toBe('5');
        expect(sqlState?.latestMainSeq).toBe(5);
        expect(sqlState?.totalReadable).toBe(5);
    });

    it('S4 (real node:sqlite): covers all 4 SQLite timeout boundaries (beforeBegin / midSql / beforeCommit / afterCommit) with outcome_unknown quarantine & epoch reconciliation', async () => {
        interface NodeSqliteStatement {
            run(...params: unknown[]): { changes: number; lastInsertRowid: number };
            get(...params: unknown[]): Record<string, unknown> | undefined;
            all(...params: unknown[]): Array<Record<string, unknown>>;
        }
        interface NodeSqliteDb {
            exec(sql: string): void;
            prepare(sql: string): NodeSqliteStatement;
            close(): void;
        }
        const modName = 'node:sqlite';
        const sqliteMod = (await import(/* @vite-ignore */ modName)) as {
            DatabaseSync: new (path: string) => NodeSqliteDb;
        };

        type PausePoint = 'beforeBegin' | 'midSql' | 'beforeCommit' | 'afterCommit';

        function createNodeSqliteHarness(): {
            rawDb: NodeSqliteDb;
            dbLike: SQLiteDatabaseLike;
            armPause: (point: PausePoint) => { arrived: Promise<void>; release: () => void };
        } {
            const rawDb = new sqliteMod.DatabaseSync(':memory:');
            let txChain: Promise<void> = Promise.resolve();
            const hooks = new Map<
                PausePoint,
                { resolveArrived: () => void; waitRelease: Promise<void> }
            >();

            const armPause = (point: PausePoint) => {
                let resolveArrived!: () => void;
                let release!: () => void;
                const arrived = new Promise<void>((r) => {
                    resolveArrived = r;
                });
                const waitRelease = new Promise<void>((r) => {
                    release = r;
                });
                hooks.set(point, { resolveArrived, waitRelease });
                return { arrived, release };
            };

            const maybePause = async (point: PausePoint) => {
                const h = hooks.get(point);
                if (!h) return;
                hooks.delete(point);
                h.resolveArrived();
                await h.waitRelease;
            };

            const executor: SQLiteExecutorLike = {
                async execAsync(source: string) {
                    rawDb.exec(source);
                },
                async runAsync(source: string, ...params: unknown[]) {
                    if (source.includes('DELETE FROM') || source.includes('INSERT INTO')) {
                        await maybePause('midSql');
                    }
                    const res = rawDb.prepare(source).run(...params);
                    return {
                        changes: Number(res.changes),
                        lastInsertRowId: Number(res.lastInsertRowid),
                    };
                },
                async getFirstAsync<T>(source: string, ...params: unknown[]): Promise<T | null> {
                    const row = rawDb.prepare(source).get(...params);
                    return (row as T | undefined) ?? null;
                },
                async getAllAsync<T>(source: string, ...params: unknown[]): Promise<T[]> {
                    return rawDb.prepare(source).all(...params) as T[];
                },
            };

            const dbLike: SQLiteDatabaseLike = {
                ...executor,
                async withExclusiveTransactionAsync(task) {
                    const prev = txChain;
                    let releaseLock!: () => void;
                    txChain = new Promise<void>((r) => {
                        releaseLock = r;
                    });
                    await prev;
                    try {
                        await maybePause('beforeBegin');
                        rawDb.exec('BEGIN IMMEDIATE');
                        try {
                            await task(executor);
                        } catch (err) {
                            rawDb.exec('ROLLBACK');
                            throw err;
                        }
                        await maybePause('beforeCommit');
                        rawDb.exec('COMMIT');
                        await maybePause('afterCommit');
                    } finally {
                        releaseLock();
                    }
                },
            };
            return { rawDb, dbLike, armPause };
        }

        const { rawDb, dbLike, armPause } = createNodeSqliteHarness();
        const repo = new SQLiteChatV2Repository({
            openDatabase: async () => dbLike,
            writeTimeoutMs: 25,
        });
        const notifiedEpochs: CacheEpoch[] = [];
        repo.subscribeCacheEpoch('acct_s4', (ep) => notifiedEpochs.push(ep));

        // Seed 2 messages under epoch 1
        const seed = await repo.upsertMainRowsAtomic({
            accountKey: 'acct_s4',
            sessionId: 'sess_s4',
            expectedCacheEpoch: 1,
            rows: [makeMainRow(1), makeMainRow(2)],
        });
        expect(seed.committed).toBe(true);

        // --- Boundary 1: Timeout BEFORE transaction begins (`pending` -> `aborted`, rolled back!) ---
        const p1 = armPause('beforeBegin');
        const clearBeforeBegin = repo.clearAllWithEpochBarrier('acct_s4');
        await p1.arrived;
        await expect(clearBeforeBegin).rejects.toSatisfy(
            (e: unknown) =>
                e instanceof SQLiteWriteTimeoutError &&
                e.outcome === 'aborted' &&
                e.phase === 'pending',
        );
        p1.release();
        await new Promise((r) => setTimeout(r, 15));
        expect(await repo.getCacheEpoch('acct_s4')).toBe(1);
        expect(await repo.getAllMainRows('acct_s4', 'sess_s4')).toHaveLength(2);
        expect(notifiedEpochs).toEqual([]);

        // --- Boundary 2: Timeout MID-SQL (`executing` -> `aborted`, rolled back!) ---
        const p2 = armPause('midSql');
        const clearMidSql = repo.clearAllWithEpochBarrier('acct_s4');
        await p2.arrived;
        await expect(clearMidSql).rejects.toSatisfy(
            (e: unknown) =>
                e instanceof SQLiteWriteTimeoutError &&
                e.outcome === 'aborted' &&
                e.phase === 'executing',
        );
        p2.release();
        await new Promise((r) => setTimeout(r, 15));
        expect(await repo.getCacheEpoch('acct_s4')).toBe(1);
        expect(await repo.getAllMainRows('acct_s4', 'sess_s4')).toHaveLength(2);
        expect(notifiedEpochs).toEqual([]);

        // --- Boundary 3: Timeout AFTER callback returned, BEFORE COMMIT finishes (`committing` -> `outcome_unknown`!) ---
        const p3 = armPause('beforeCommit');
        const clearBeforeCommit = repo.clearAllWithEpochBarrier('acct_s4');
        await p3.arrived;
        await expect(clearBeforeCommit).rejects.toSatisfy(
            (e: unknown) =>
                e instanceof SQLiteWriteTimeoutError &&
                e.outcome === 'outcome_unknown' &&
                e.phase === 'committing' &&
                e.isClearOperation === true,
        );

        // Queue a subsequent stale epoch-1 write while COMMIT is still quarantined!
        let subsequentDone = false;
        const staleFollowUp = repo
            .upsertMainRowsAtomic({
                accountKey: 'acct_s4',
                sessionId: 'sess_s4',
                expectedCacheEpoch: 1,
                rows: [makeMainRow(3)],
            })
            .then((r) => {
                subsequentDone = true;
                return r;
            });

        await new Promise((r) => setTimeout(r, 15));
        // Quarantined! Subsequent write MUST NOT run before delayed COMMIT settles!
        expect(subsequentDone).toBe(false);

        // Now release delayed COMMIT -> SQLite commits epoch 2, reconciler emits epoch=2 notification,
        // and quarantined epoch-1 write wakes up and is cleanly REJECTED as stale_cache_epoch!
        p3.release();
        await repo.waitForRecovery();
        const followUpRes = await staleFollowUp;
        expect(followUpRes).toEqual({
            committed: false,
            reason: 'stale_cache_epoch',
            currentEpoch: 2,
        });
        expect(await repo.getCacheEpoch('acct_s4')).toBe(2);
        expect(await repo.getAllMainRows('acct_s4', 'sess_s4')).toEqual([]);
        expect(notifiedEpochs).toEqual([2]);

        // --- Boundary 4: Timeout AFTER COMMIT finishes, BEFORE close/post-commit finishes ---
        const p4 = armPause('afterCommit');
        const clearAfterCommit = repo.clearAllWithEpochBarrier('acct_s4');
        await p4.arrived;
        await expect(clearAfterCommit).rejects.toSatisfy(
            (e: unknown) =>
                e instanceof SQLiteWriteTimeoutError &&
                e.outcome === 'outcome_unknown' &&
                e.isClearOperation === true,
        );
        p4.release();
        await repo.waitForRecovery();
        expect(await repo.getCacheEpoch('acct_s4')).toBe(3);
        // Deduplicated: epoch 3 notified EXACTLY once!
        expect(notifiedEpochs).toEqual([2, 3]);

        rawDb.close();
    });

    it('P1-4: IndexedDBChatV2Repository survives localStorage SecurityError & indexedDB.open() rejection with explicit memory_only mode', async () => {
        // Simulate throwing localStorage getter & failing indexedDB.open
        const throwingIdb = {
            open: () => {
                throw new DOMException('Blocked by sandbox', 'SecurityError');
            },
        } as unknown as IDBFactory;

        const repo = new IndexedDBChatV2Repository({
            dbName: 'restricted-test-db',
            indexedDB: throwingIdb,
            createBroadcastChannel: () => {
                throw new Error('BroadcastChannel disallowed');
            },
            storage: {
                getItem: () => {
                    throw new Error('SecurityError');
                },
                setItem: () => {
                    throw new Error('SecurityError');
                },
            },
        });

        const epoch = await repo.getCacheEpoch('acct_priv');
        expect(epoch).toBe(1);
        expect(repo.getStorageMode()).toBe('memory_only');

        const res = await repo.upsertMainRowsAtomic({
            accountKey: 'acct_priv',
            sessionId: 'sess_priv',
            expectedCacheEpoch: epoch,
            rows: [makeMainRow(1)],
        });
        expect(res.committed).toBe(true);
        expect(await repo.getAllMainRows('acct_priv', 'sess_priv')).toHaveLength(1);
        repo.dispose();
    });
});
