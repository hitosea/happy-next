import fastify from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FOLD_INDEX_SCHEMA_VERSION } from "happy-wire";
import { type Fastify } from "../api/types";

type SessionRow = { id: string; accountId: string };
type MessageRow = {
    id: string;
    sessionId: string;
    seq: number;
    localId: string | null;
    content: unknown;
    sentBy: string | null;
    sentByName: string | null;
    kind: string | null;
    landmark: string | null;
    createdAt: Date;
    updatedAt: Date;
};
type FoldRow = {
    id: string;
    sessionId: string;
    fromSeq: number;
    toSeq: number;
    anchorSeq: number;
    visibleSeqs: number[];
    schemaVersion: number;
    summaryCiphertext: string;
    createdAt: Date;
    updatedAt: Date;
};

const {
    state,
    resetState,
    seedSession,
    seedMessage,
    dbMock,
    canViewSessionMock,
    checkSessionAccessMock,
} = vi.hoisted(() => {
    const state = {
        sessions: [] as SessionRow[],
        messages: [] as MessageRow[],
        folds: [] as FoldRow[],
        accessByUserSession: new Map<string, "owner" | "admin" | "view">(),
        nextId: 1,
    };

    const resetState = () => {
        state.sessions = [];
        state.messages = [];
        state.folds = [];
        state.accessByUserSession.clear();
        state.nextId = 1;
    };

    const seedSession = (id: string, accountId: string) => {
        state.sessions.push({ id, accountId });
        state.accessByUserSession.set(`${accountId}:${id}`, "owner");
    };

    const seedMessage = (sessionId: string, seq: number, text = `msg-${seq}`) => {
        const now = new Date(1700000000000 + seq * 1000);
        state.messages.push({
            id: `m-${sessionId}-${seq}`,
            sessionId,
            seq,
            localId: `l-${seq}`,
            content: { t: "encrypted", c: text },
            sentBy: null,
            sentByName: null,
            kind: null,
            landmark: null,
            createdAt: now,
            updatedAt: now,
        });
    };

    function matchesSeqCond(seq: number, cond: any): boolean {
        if (cond === undefined) return true;
        if (typeof cond === "number") return seq === cond;
        if (cond.gt !== undefined && !(seq > cond.gt)) return false;
        if (cond.gte !== undefined && !(seq >= cond.gte)) return false;
        if (cond.lt !== undefined && !(seq < cond.lt)) return false;
        if (cond.lte !== undefined && !(seq <= cond.lte)) return false;
        if (Array.isArray(cond.in) && !cond.in.includes(seq)) return false;
        return true;
    }

    function matchesMessageWhere(row: MessageRow, where: any): boolean {
        if (!where) return true;
        if (where.sessionId && row.sessionId !== where.sessionId) return false;
        if (where.id && row.id !== where.id) return false;
        if (where.seq !== undefined && !matchesSeqCond(row.seq, where.seq)) return false;
        if (Array.isArray(where.OR)) {
            if (!where.OR.some((branch: any) => matchesMessageWhere(row, branch))) return false;
        }
        return true;
    }

    function matchesFoldWhere(row: FoldRow, where: any): boolean {
        if (!where) return true;
        if (where.sessionId && row.sessionId !== where.sessionId) return false;
        if (where.id && row.id !== where.id) return false;
        if (where.schemaVersion !== undefined && row.schemaVersion !== where.schemaVersion) return false;
        if (where.fromSeq !== undefined && !matchesSeqCond(row.fromSeq, where.fromSeq)) return false;
        if (where.toSeq !== undefined && !matchesSeqCond(row.toSeq, where.toSeq)) return false;
        if (Array.isArray(where.OR)) {
            if (!where.OR.some((branch: any) => matchesFoldWhere(row, branch))) return false;
        }
        return true;
    }

    const dbMock: any = {
        $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(dbMock)),
        session: {
            findFirst: vi.fn(async ({ where }: any) => {
                const session = state.sessions.find((s) => s.id === where.id);
                if (!session) return null;
                if (Array.isArray(where.OR)) {
                    const userId = where.OR[0]?.accountId;
                    if (session.accountId === userId || state.accessByUserSession.has(`${userId}:${session.id}`)) {
                        return { id: session.id };
                    }
                    return null;
                }
                return { id: session.id };
            }),
        },
        sessionMessage: {
            findMany: vi.fn(async ({ where, orderBy, take }: any) => {
                let rows = state.messages.filter((row) => matchesMessageWhere(row, where));
                if (orderBy?.seq === "desc") rows = [...rows].sort((a, b) => b.seq - a.seq);
                if (orderBy?.seq === "asc") rows = [...rows].sort((a, b) => a.seq - b.seq);
                if (typeof take === "number") rows = rows.slice(0, take);
                return rows;
            }),
            findFirst: vi.fn(async ({ where, orderBy }: any) => {
                let rows = state.messages.filter((row) => matchesMessageWhere(row, where));
                if (orderBy?.seq === "desc") rows = [...rows].sort((a, b) => b.seq - a.seq);
                if (orderBy?.seq === "asc") rows = [...rows].sort((a, b) => a.seq - b.seq);
                return rows[0] ?? null;
            }),
        },
        sessionFoldIndex: {
            findMany: vi.fn(async ({ where, orderBy, take }: any) => {
                let rows = state.folds.filter((row) => matchesFoldWhere(row, where));
                if (orderBy?.toSeq === "desc") rows = [...rows].sort((a, b) => b.toSeq - a.toSeq);
                if (orderBy?.fromSeq === "asc") rows = [...rows].sort((a, b) => a.fromSeq - b.fromSeq);
                if (typeof take === "number") rows = rows.slice(0, take);
                return rows;
            }),
            findFirst: vi.fn(async ({ where }: any) => {
                return state.folds.find((row) => matchesFoldWhere(row, where)) ?? null;
            }),
            deleteMany: vi.fn(async ({ where }: any) => {
                const before = state.folds.length;
                state.folds = state.folds.filter((row) => !matchesFoldWhere(row, where));
                return { count: before - state.folds.length };
            }),
            create: vi.fn(async ({ data }: any) => {
                const now = new Date();
                const row: FoldRow = {
                    id: `fold-${state.nextId++}`,
                    sessionId: data.sessionId,
                    fromSeq: data.fromSeq,
                    toSeq: data.toSeq,
                    anchorSeq: data.anchorSeq,
                    visibleSeqs: [...data.visibleSeqs],
                    schemaVersion: data.schemaVersion,
                    summaryCiphertext: data.summaryCiphertext,
                    createdAt: now,
                    updatedAt: now,
                };
                state.folds.push(row);
                return row;
            }),
        },
    };

    const canViewSessionMock = vi.fn(async (userId: string, sessionId: string) => (
        state.accessByUserSession.has(`${userId}:${sessionId}`)
    ));
    const checkSessionAccessMock = vi.fn(async (userId: string, sessionId: string) => {
        const level = state.accessByUserSession.get(`${userId}:${sessionId}`);
        if (!level) return null;
        return { level, isOwner: level === "owner" };
    });

    return {
        state,
        resetState,
        seedSession,
        seedMessage,
        dbMock,
        canViewSessionMock,
        checkSessionAccessMock,
    };
});

vi.mock("@/storage/db", () => ({ db: dbMock }));
vi.mock("@/app/share/accessControl", () => ({
    canSendMessages: vi.fn(async () => true),
    canViewSession: canViewSessionMock,
    checkSessionAccess: checkSessionAccessMock,
    requireAccessLevel: (access: { level: string }, minLevel: string) => {
        const rank: Record<string, number> = { view: 1, edit: 2, admin: 3, owner: 4 };
        return (rank[access.level] ?? 0) >= (rank[minLevel] ?? 99);
    },
}));
vi.mock("@/app/events/eventRouter", () => ({
    buildPendingMessageDeleteEphemeral: vi.fn(),
    buildPendingMessageUpsertEphemeral: vi.fn(),
    eventRouter: { emitEphemeral: vi.fn(), emitToSessionSubscribers: vi.fn() },
}));
vi.mock("@/app/presence/sessionTurnRuntime", () => ({
    isSessionBusy: vi.fn(() => false),
    markDispatched: vi.fn(),
}));
vi.mock("@/app/session/pendingMessageService", () => ({
    deletePendingMessage: vi.fn(),
    enqueuePendingMessage: vi.fn(),
    listPendingMessages: vi.fn(async () => []),
    listScheduledSessions: vi.fn(async () => []),
    hasDispatchablePendingMessage: vi.fn(async () => false),
    pausePendingMessage: vi.fn(),
    pinPendingMessage: vi.fn(),
    releasePendingMessageForSendNow: vi.fn(),
    updatePendingMessageContent: vi.fn(),
    updatePendingMessageDeliverAt: vi.fn(),
}));
vi.mock("@/app/session/pendingMessageAutoDispatch", () => ({ dispatchNextPendingIfPossible: vi.fn() }));
vi.mock("@/app/session/pendingMessageSteer", () => ({ steerPendingMessage: vi.fn() }));
vi.mock("@/app/session/sessionMessageDispatch", () => ({
    dispatchSessionMessage: vi.fn(),
    sessionMessageKinds: ["text", "other"] as const,
}));
vi.mock("@/app/session/sessionResourceMarksAdd", () => ({ sessionResourceMarksAdd: vi.fn(async () => true) }));
vi.mock("../api/routes/firstMessageReplay", () => ({ scheduleFirstMessageReplay: vi.fn() }));

import { v3SessionRoutes } from "../api/routes/v3SessionRoutes";

async function createApp(): Promise<Fastify> {
    const app = fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate("authenticate", async (request: any, reply: any) => {
        const userId = request.headers["x-user-id"];
        if (typeof userId !== "string" || !userId) {
            return reply.code(401).send({ error: "Unauthorized" });
        }
        request.userId = userId;
    });
    v3SessionRoutes(app);
    await app.ready();
    return app;
}

describe("sessionFoldIndex & v3 fold routes", () => {
    let app: Fastify | null = null;

    beforeEach(() => {
        resetState();
        vi.clearAllMocks();
    });

    afterEach(async () => {
        if (app) {
            await app.close();
            app = null;
        }
    });

    it("persists fold indexes for owner/admin, rejects view-only users, and replaces overlapping ranges", async () => {
        seedSession("s1", "owner-1");
        state.accessByUserSession.set("viewer-1:s1", "view");
        app = await createApp();

        const forbidden = await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "viewer-1" },
            payload: {
                entries: [{
                    fromSeq: 2,
                    toSeq: 10,
                    anchorSeq: 2,
                    visibleSeqs: [10],
                    schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                    summaryCiphertext: "enc-1",
                }],
            },
        });
        expect(forbidden.statusCode).toBe(403);

        const ok1 = await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "owner-1" },
            payload: {
                entries: [{
                    fromSeq: 2,
                    toSeq: 10,
                    anchorSeq: 2,
                    visibleSeqs: [10, 5],
                    schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                    summaryCiphertext: "enc-1",
                }],
            },
        });
        expect(ok1.statusCode).toBe(200);
        expect(ok1.json().entries).toEqual([{
            id: "2-10",
            fromSeq: 2,
            toSeq: 10,
            anchorSeq: 2,
            visibleSeqs: [5, 10],
            schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
            summaryCiphertext: "enc-1",
        }]);

        // Replace overlapping range [2, 10] with [2, 12]
        const ok2 = await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "owner-1" },
            payload: {
                entries: [{
                    fromSeq: 2,
                    toSeq: 12,
                    anchorSeq: 2,
                    visibleSeqs: [12],
                    schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                    summaryCiphertext: "enc-2",
                }],
            },
        });
        expect(ok2.statusCode).toBe(200);
        expect(state.folds).toHaveLength(1);
        expect(state.folds[0].toSeq).toBe(12);
    });

    it("skips hidden rows in view=folded pagination while keeping prompts, visibleSeqs, and straddling turns intact", async () => {
        seedSession("s1", "owner-1");
        // seq 1..30:
        // Turn 1: prompt=1, folded process 2..10 (visible: 10)
        // Turn 2: prompt=11, folded process 12..25 (visible: 18, 25)
        // Turn 3 (open/latest): prompt=26, messages 27..30
        for (let seq = 1; seq <= 30; seq++) {
            seedMessage("s1", seq);
        }
        app = await createApp();

        await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "owner-1" },
            payload: {
                entries: [
                    {
                        fromSeq: 2,
                        toSeq: 10,
                        anchorSeq: 2,
                        visibleSeqs: [10],
                        schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                        summaryCiphertext: "enc-t1",
                    },
                    {
                        fromSeq: 12,
                        toSeq: 25,
                        anchorSeq: 12,
                        visibleSeqs: [18, 25],
                        schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                        summaryCiphertext: "enc-t2",
                    },
                ],
            },
        });

        // Paging backwards from before_seq=26 (below Turn 3) should skip hidden rows 12..17, 19..24 and 2..9
        const folded = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/messages?view=folded&before_seq=26&limit=20",
            headers: { "x-user-id": "owner-1" },
        });
        expect(folded.statusCode).toBe(200);
        const body = folded.json();
        expect(body.view).toBe("folded");
        expect(body.messages.map((m: any) => m.seq)).toEqual([25, 18, 11, 10, 1]);
        expect(body.folds.map((f: any) => f.id)).toEqual(["12-25", "2-10"]);
        expect(body.hasMore).toBe(false);
        expect(body.nextBeforeSeq).toBe(1);

        // Straddling cursor (before_seq=20 cuts inside Turn 2 [12..25]):
        // Turn 2 must NOT be split into a half-folded placeholder; 19..12 are returned in full while Turn 1 [2..10] folds.
        const straddle = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/messages?view=folded&before_seq=20&limit=20",
            headers: { "x-user-id": "owner-1" },
        });
        expect(straddle.statusCode).toBe(200);
        const straddleBody = straddle.json();
        expect(straddleBody.messages.map((m: any) => m.seq)).toEqual([19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 1]);
        expect(straddleBody.folds.map((f: any) => f.id)).toEqual(["2-10"]);
    });

    it("falls back to full rows when fold schema version does not match", async () => {
        seedSession("s1", "owner-1");
        for (let seq = 1; seq <= 6; seq++) seedMessage("s1", seq);
        app = await createApp();

        await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "owner-1" },
            payload: {
                entries: [{
                    fromSeq: 2,
                    toSeq: 5,
                    anchorSeq: 2,
                    visibleSeqs: [5],
                    schemaVersion: 1,
                    summaryCiphertext: "enc-old",
                }],
            },
        });

        const res = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/messages?view=folded&before_seq=6&fold_version=2&limit=20",
            headers: { "x-user-id": "owner-1" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().folds).toEqual([]);
        expect(res.json().messages.map((m: any) => m.seq)).toEqual([5, 4, 3, 2, 1]);
    });

    it("expands a fold range with pagination and locates messages inside or outside folds", async () => {
        seedSession("s1", "owner-1");
        for (let seq = 1; seq <= 15; seq++) seedMessage("s1", seq);
        app = await createApp();

        await app.inject({
            method: "PUT",
            url: "/v3/sessions/s1/fold-index",
            headers: { "x-user-id": "owner-1" },
            payload: {
                entries: [{
                    fromSeq: 3,
                    toSeq: 10,
                    anchorSeq: 3,
                    visibleSeqs: [10],
                    schemaVersion: FOLD_INDEX_SCHEMA_VERSION,
                    summaryCiphertext: "enc-t1",
                }],
            },
        });

        // Expand page 1 (limit=4 -> 3,4,5,6)
        const expand1 = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/folds/3-10/messages?limit=4",
            headers: { "x-user-id": "owner-1" },
        });
        expect(expand1.statusCode).toBe(200);
        expect(expand1.json().messages.map((m: any) => m.seq)).toEqual([3, 4, 5, 6]);
        expect(expand1.json().hasMore).toBe(true);

        // Expand page 2 (after_seq=6 -> 7,8,9,10)
        const expand2 = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/folds/3-10/messages?after_seq=6&limit=4",
            headers: { "x-user-id": "owner-1" },
        });
        expect(expand2.statusCode).toBe(200);
        expect(expand2.json().messages.map((m: any) => m.seq)).toEqual([7, 8, 9, 10]);
        expect(expand2.json().hasMore).toBe(false);

        // Locate hidden message by seq
        const locHidden = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/folds/locate?seq=6",
            headers: { "x-user-id": "owner-1" },
        });
        expect(locHidden.statusCode).toBe(200);
        expect(locHidden.json()).toMatchObject({
            targetSeq: 6,
            isHidden: true,
            fold: { id: "3-10", fromSeq: 3, toSeq: 10 },
        });

        // Locate visible answer by message_id
        const locVisible = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/folds/locate?message_id=m-s1-10",
            headers: { "x-user-id": "owner-1" },
        });
        expect(locVisible.statusCode).toBe(200);
        expect(locVisible.json()).toMatchObject({
            targetSeq: 10,
            isHidden: false,
            fold: { id: "3-10" },
        });

        // Locate message outside any fold
        const locOutside = await app.inject({
            method: "GET",
            url: "/v3/sessions/s1/folds/locate?seq=12",
            headers: { "x-user-id": "owner-1" },
        });
        expect(locOutside.statusCode).toBe(200);
        expect(locOutside.json()).toEqual({ fold: null, targetSeq: 12, isHidden: false });
    });
});
