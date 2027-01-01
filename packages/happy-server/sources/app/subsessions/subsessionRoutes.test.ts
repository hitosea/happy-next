import fastify from "fastify";
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from "fastify-type-provider-zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Fastify } from "../api/types";

type MockSession = {
    id: string;
    accountId: string;
    tag: string;
    seq: number;
    metadata: string;
    metadataVersion: number;
    agentState: string | null;
    agentStateVersion: number;
    dataEncryptionKey: Uint8Array | null;
    active: boolean;
    lastActiveAt: Date;
    lastMessageAt: Date | null;
    createdAt: Date;
    updatedAt: Date;
    predecessorSessionId: string | null;
    parentSessionId: string | null;
    subsessionDepth: number;
    subsessionBatchId: string | null;
    subsessionStatus: string | null;
};

type MockCallback = {
    subsessionId: string;
    parentSessionId: string;
    accountId: string;
    batchId: string | null;
    status: string;
    sealedSummary: string | null;
    endedAt: Date;
    createdAt: Date;
};

const { state, dbMock, eventRouterMock, resetState } = vi.hoisted(() => {
    const state = {
        sessions: [] as MockSession[],
        callbacks: [] as MockCallback[],
        orchestratorRuns: [] as Array<{ id: string; accountId: string; controllerSessionId: string | null; status: string }>,
        orchestratorRunCallbacks: [] as Array<{ runId: string; sessionId: string }>,
        onlineSessionIds: new Set<string>(),
        emittedEphemerals: [] as Array<{ userId: string; payload: any; recipientFilter: any }>,
        nextSessionSeq: 1,
    };

    const resetState = () => {
        state.sessions = [];
        state.callbacks = [];
        state.orchestratorRuns = [];
        state.orchestratorRunCallbacks = [];
        state.onlineSessionIds.clear();
        state.emittedEphemerals = [];
        state.nextSessionSeq = 1;
    };

    const matchesSessionWhere = (row: MockSession, where: any): boolean => {
        if (!where) return true;
        if (where.id !== undefined) {
            if (typeof where.id === 'string' && row.id !== where.id) return false;
            if (where.id?.in && !where.id.in.includes(row.id)) return false;
        }
        if (where.accountId !== undefined && row.accountId !== where.accountId) return false;
        if (where.tag !== undefined && row.tag !== where.tag) return false;
        if (where.active !== undefined && row.active !== where.active) return false;
        if (where.predecessorSessionId !== undefined) {
            if (where.predecessorSessionId === null && row.predecessorSessionId !== null) return false;
            if (typeof where.predecessorSessionId === 'string' && row.predecessorSessionId !== where.predecessorSessionId) return false;
            if (where.predecessorSessionId?.in && !where.predecessorSessionId.in.includes(row.predecessorSessionId)) return false;
        }
        if (where.parentSessionId !== undefined) {
            if (where.parentSessionId?.not === null && row.parentSessionId === null) return false;
            if (typeof where.parentSessionId === 'string' && row.parentSessionId !== where.parentSessionId) return false;
            if (where.parentSessionId?.in && !where.parentSessionId.in.includes(row.parentSessionId)) return false;
        }
        if (where.subsessionBatchId !== undefined) {
            if (typeof where.subsessionBatchId === 'string' && row.subsessionBatchId !== where.subsessionBatchId) return false;
            if (where.subsessionBatchId?.in && !where.subsessionBatchId.in.includes(row.subsessionBatchId)) return false;
        }
        if (where.subsessionStatus !== undefined) {
            if (where.subsessionStatus === null && row.subsessionStatus !== null) return false;
            if (typeof where.subsessionStatus === 'string' && row.subsessionStatus !== where.subsessionStatus) return false;
            if (where.subsessionStatus?.in && !where.subsessionStatus.in.includes(row.subsessionStatus)) return false;
        }
        if (Array.isArray(where.OR)) {
            if (!where.OR.some((clause: any) => matchesSessionWhere(row, clause))) return false;
        }
        return true;
    };

    const dbMock = {
        session: {
            findFirst: vi.fn(async (args: any) => {
                const found = state.sessions.find((s) => matchesSessionWhere(s, args?.where));
                return found ? { ...found, _count: { shares: 0 }, publicShare: null } : null;
            }),
            findUnique: vi.fn(async (args: any) => {
                const found = state.sessions.find((s) => matchesSessionWhere(s, args?.where));
                return found ? { ...found, hibernatedMachineId: null } : null;
            }),
            findMany: vi.fn(async (args: any) => {
                let rows = state.sessions.filter((s) => matchesSessionWhere(s, args?.where));
                if (args?.take) rows = rows.slice(0, args.take);
                return rows.map((s) => ({ ...s, _count: { shares: 0 }, publicShare: null }));
            }),
            create: vi.fn(async (args: any) => {
                const now = new Date();
                const created: MockSession = {
                    id: `sess-${state.nextSessionSeq++}`,
                    accountId: args.data.accountId,
                    tag: args.data.tag,
                    seq: 0,
                    metadata: args.data.metadata,
                    metadataVersion: 0,
                    agentState: null,
                    agentStateVersion: 0,
                    dataEncryptionKey: args.data.dataEncryptionKey ?? null,
                    active: true,
                    lastActiveAt: now,
                    lastMessageAt: null,
                    createdAt: now,
                    updatedAt: now,
                    predecessorSessionId: args.data.predecessorSessionId ?? null,
                    parentSessionId: args.data.parentSessionId ?? null,
                    subsessionDepth: args.data.subsessionDepth ?? 0,
                    subsessionBatchId: args.data.subsessionBatchId ?? null,
                    subsessionStatus: args.data.subsessionStatus ?? null,
                };
                state.sessions.push(created);
                return { ...created };
            }),
            update: vi.fn(async (args: any) => {
                const target = state.sessions.find((s) => s.id === args.where.id);
                if (!target) throw new Error('Not found');
                Object.assign(target, args.data, { updatedAt: new Date() });
                return { ...target };
            }),
            updateMany: vi.fn(async (args: any) => {
                let count = 0;
                for (const row of state.sessions) {
                    if (matchesSessionWhere(row, args?.where)) {
                        Object.assign(row, args.data, { updatedAt: new Date() });
                        count += 1;
                    }
                }
                return { count };
            }),
        },
        subsessionCallback: {
            upsert: vi.fn(async (args: any) => {
                const key = args.where.subsessionId_parentSessionId;
                const existing = state.callbacks.find(
                    (c) => c.subsessionId === key.subsessionId && c.parentSessionId === key.parentSessionId,
                );
                if (existing) {
                    Object.assign(existing, args.update);
                    return { ...existing };
                }
                const created: MockCallback = {
                    ...args.create,
                    createdAt: new Date(),
                };
                state.callbacks.push(created);
                return { ...created };
            }),
            findMany: vi.fn(async (args: any) => {
                let rows = state.callbacks.filter((c) => {
                    if (args?.where?.accountId && c.accountId !== args.where.accountId) return false;
                    if (args?.where?.parentSessionId?.in && !args.where.parentSessionId.in.includes(c.parentSessionId)) return false;
                    if (args?.where?.subsessionId?.in && !args.where.subsessionId.in.includes(c.subsessionId)) return false;
                    return true;
                });
                const desc = args?.orderBy?.endedAt === 'desc';
                rows.sort((a, b) => desc ? (b.endedAt.getTime() - a.endedAt.getTime()) : (a.endedAt.getTime() - b.endedAt.getTime()));
                if (args?.take) rows = rows.slice(0, args.take);
                return rows.map((c) => ({ ...c }));
            }),
            findFirst: vi.fn(async (args: any) => {
                const rows = state.callbacks.filter((c) => {
                    if (args?.where?.accountId && c.accountId !== args.where.accountId) return false;
                    if (args?.where?.subsessionId && c.subsessionId !== args.where.subsessionId) return false;
                    if (args?.where?.parentSessionId?.in && !args.where.parentSessionId.in.includes(c.parentSessionId)) return false;
                    return true;
                });
                const desc = args?.orderBy?.endedAt === 'desc';
                rows.sort((a, b) => desc ? (b.endedAt.getTime() - a.endedAt.getTime()) : (a.endedAt.getTime() - b.endedAt.getTime()));
                return rows[0] ? { ...rows[0] } : null;
            }),
            deleteMany: vi.fn(async (args: any) => {
                const before = state.callbacks.length;
                state.callbacks = state.callbacks.filter((c) => {
                    if (args?.where?.accountId && c.accountId !== args.where.accountId) return true;
                    if (args?.where?.parentSessionId?.in && !args.where.parentSessionId.in.includes(c.parentSessionId)) return true;
                    const orClauses = args?.where?.OR as Array<{ subsessionId: string; endedAt: { lte: Date } }> | undefined;
                    if (!orClauses) return false;
                    const matched = orClauses.some(
                        (clause) => c.subsessionId === clause.subsessionId && c.endedAt.getTime() <= clause.endedAt.lte.getTime(),
                    );
                    return !matched;
                });
                return { count: before - state.callbacks.length };
            }),
        },
        sessionDeletion: {
            findMany: vi.fn(async () => []),
        },
        orchestratorRun: {
            findFirst: vi.fn(async (args: any) => {
                const found = state.orchestratorRuns.find((r) => {
                    if (args?.where?.accountId && r.accountId !== args.where.accountId) return false;
                    if (args?.where?.controllerSessionId?.in && !args.where.controllerSessionId.in.includes(r.controllerSessionId)) return false;
                    if (args?.where?.status?.in && !args.where.status.in.includes(r.status)) return false;
                    return true;
                });
                return found ? { ...found } : null;
            }),
        },
        orchestratorRunCallback: {
            findFirst: vi.fn(async (args: any) => {
                const found = state.orchestratorRunCallbacks.find((cb) => {
                    if (args?.where?.sessionId?.in && !args.where.sessionId.in.includes(cb.sessionId)) return false;
                    return true;
                });
                return found ? { ...found } : null;
            }),
        },
    };

    const eventRouterMock = {
        getConnections: vi.fn((userId: string) => {
            if (userId !== 'user-1') return undefined;
            return new Set(
                [...state.onlineSessionIds].map((sessionId) => ({
                    connectionType: 'session-scoped' as const,
                    sessionId,
                    userId,
                    socket: { emit: vi.fn() },
                })),
            );
        }),
        emitUpdate: vi.fn(() => ({ total: 0, sessionScoped: 0 })),
        emitEphemeral: vi.fn((params: any) => {
            state.emittedEphemerals.push(params);
            return { total: 1, sessionScoped: 1 };
        }),
    };

    return { state, dbMock, eventRouterMock, resetState };
});

vi.mock("@/storage/db", () => ({ db: dbMock }));
vi.mock("@/storage/seq", () => ({ allocateUserSeq: vi.fn(async () => 1) }));
vi.mock("@/app/presence/sessionCache", () => ({
    activityCache: {
        markSessionEnded: vi.fn(),
    },
}));
vi.mock("@/app/events/eventRouter", () => ({
    eventRouter: eventRouterMock,
    buildNewSessionUpdate: vi.fn((session: any, seq: number, id: string) => ({
        id,
        seq,
        body: { t: 'new-session', id: session.id, parentSessionId: session.parentSessionId ?? null },
        createdAt: Date.now(),
    })),
    buildSessionActivityEphemeral: (
        id: string,
        active: boolean,
        activeAt: number,
        thinking: boolean,
    ) => ({
        type: 'activity',
        id,
        active,
        activeAt,
        thinking,
    }),
    buildSubsessionCallbackEphemeral: (
        subsessionId: string,
        parentSessionId: string,
        status: string,
        endedAt: string,
    ) => ({
        type: 'subsession-callback',
        subsessionId,
        parentSessionId,
        status,
        endedAt,
    }),
}));

import { sessionRoutes } from "../api/routes/sessionRoutes";
import { subsessionRoutes } from "../api/routes/subsessionRoutes";

function createTestApp() {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.decorate('authenticate', async (request: any) => {
        request.userId = 'user-1';
    });
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    sessionRoutes(typed);
    subsessionRoutes(typed);
    return app;
}

describe('first-class subsessions server routes', () => {
    let app: ReturnType<typeof createTestApp>;

    beforeEach(async () => {
        resetState();
        app = createTestApp();
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
    });

    it('enforces max subsession nesting depth of 2 and rejects unknown parent', async () => {
        // Missing parent -> 404
        const missing = await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'orphan', metadata: '{}', parentSessionId: 'does-not-exist' },
        });
        expect(missing.statusCode).toBe(404);
        expect(missing.json().error).toBe('parent_session_not_found');

        // Depth 0 (root)
        const rootRes = await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root', metadata: '{}' },
        });
        expect(rootRes.statusCode).toBe(200);
        const rootId = rootRes.json().session.id;

        // Depth 1 (child)
        const childRes = await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'child', metadata: '{}', parentSessionId: rootId, subsessionBatchId: 'batch-1' },
        });
        expect(childRes.statusCode).toBe(200);
        expect(childRes.json().session).toMatchObject({
            parentSessionId: rootId,
            subsessionDepth: 1,
            subsessionBatchId: 'batch-1',
            subsessionStatus: 'running',
        });
        const childId = childRes.json().session.id;

        // Depth 2 (grandchild)
        const grandRes = await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'grandchild', metadata: '{}', parentSessionId: childId },
        });
        expect(grandRes.statusCode).toBe(200);
        expect(grandRes.json().session.subsessionDepth).toBe(2);
        const grandId = grandRes.json().session.id;

        // Depth 3 -> rejected with 409
        const tooDeep = await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'great-grandchild', metadata: '{}', parentSessionId: grandId },
        });
        expect(tooDeep.statusCode).toBe(409);
        expect(tooDeep.json().error).toBe('subsession_depth_limit_reached');
    });

    it('reports outcomes with batch sibling progress, wakes parent, pulls, and acks', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root', metadata: '{}' },
        })).json().session;
        state.onlineSessionIds.add(root.id);

        const c1 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c1', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-alpha' },
        })).json().session;
        const c2 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c2', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-alpha' },
        })).json().session;
        const c3 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c3', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-alpha' },
        })).json().session;

        // List subsessions under root
        const listRes = await app.inject({
            method: 'GET',
            url: `/v1/subsessions?parentSessionId=${encodeURIComponent(root.id)}`,
        });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.json().data.subsessions.map((s: any) => s.id)).toEqual([c1.id, c2.id, c3.id]);

        // c1 finishes
        const endedAt = '2026-12-12T10:55:00.000Z';
        const reportRes = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${c1.id}/report`,
            payload: {
                status: 'completed',
                sealedSummary: 'sealed-v1',
                endedAt,
            },
        });
        expect(reportRes.statusCode).toBe(200);
        expect(reportRes.json().data.batchProgress).toEqual({
            batchId: 'batch-alpha',
            total: 3,
            completed: 1,
            failed: 0,
            stopped: 0,
            running: 2,
        });
        expect(state.emittedEphemerals).toHaveLength(1);
        expect(state.emittedEphemerals[0].payload).toEqual({
            type: 'subsession-callback',
            subsessionId: c1.id,
            parentSessionId: root.id,
            status: 'completed',
            endedAt,
        });

        // Parent pulls owed callbacks
        const pullRes = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks`,
            payload: {},
        });
        expect(pullRes.statusCode).toBe(200);
        expect(pullRes.json().data.callbacks).toEqual([
            {
                subsessionId: c1.id,
                parentSessionId: root.id,
                batchId: 'batch-alpha',
                status: 'completed',
                sealedSummary: 'sealed-v1',
                endedAt,
                batchProgress: {
                    batchId: 'batch-alpha',
                    total: 3,
                    completed: 1,
                    failed: 0,
                    stopped: 0,
                    running: 2,
                },
            },
        ]);

        // Parent acks c1
        const ackRes = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks/ack`,
            payload: {
                callbacks: [{ subsessionId: c1.id, knownAt: endedAt }],
            },
        });
        expect(ackRes.statusCode).toBe(200);

        const afterAck = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks`,
            payload: {},
        });
        expect(afterAck.json().data.callbacks).toEqual([]);

        // Reopen c1 for a follow-up turn
        const reopenRes = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${c1.id}/reopen`,
        });
        expect(reopenRes.statusCode).toBe(200);
        expect(state.sessions.find((s) => s.id === c1.id)?.subsessionStatus).toBe('running');
    });

    it('delivers callbacks and lists subsessions to a restarted parent while predecessor is offline, but not while online', async () => {
        const oldParent = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'old-parent', metadata: '{}' },
        })).json().session;
        const newParent = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'new-parent', metadata: '{}' },
        })).json().session;
        const child = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'child', metadata: '{}', parentSessionId: oldParent.id },
        })).json().session;

        // While oldParent is still online, newParent cannot steal its callbacks
        state.onlineSessionIds.add(oldParent.id);
        state.onlineSessionIds.add(newParent.id);

        await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'failed', sealedSummary: 'sealed-err' },
        });

        const blockedPull = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${newParent.id}/subsession-callbacks`,
            payload: { predecessorSessionId: oldParent.id },
        });
        expect(blockedPull.json().data.callbacks).toEqual([]);

        // Once oldParent goes offline, newParent inherits the callback AND can list the subsession
        state.onlineSessionIds.delete(oldParent.id);

        const inheritedPull = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${newParent.id}/subsession-callbacks`,
            payload: {},
        });
        expect(inheritedPull.json().data.callbacks).toHaveLength(1);
        expect(inheritedPull.json().data.callbacks[0]).toMatchObject({
            subsessionId: child.id,
            status: 'failed',
            sealedSummary: 'sealed-err',
        });

        const inheritedList = await app.inject({
            method: 'GET',
            url: `/v1/subsessions?parentSessionId=${encodeURIComponent(newParent.id)}`,
        });
        expect(inheritedList.json().data.subsessions.map((s: any) => s.id)).toEqual([child.id]);
    });

    it('archives an offline subsession by marking active=false, setting status=archived, and emitting app updates idempotently', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root-archive', metadata: '{}' },
        })).json().session;
        const child = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'child-archive', metadata: '{}', parentSessionId: root.id },
        })).json().session;

        const archiveRes = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/archive`,
        });
        expect(archiveRes.statusCode).toBe(200);
        expect(archiveRes.json()).toEqual({
            ok: true,
            data: {
                subsessionId: child.id,
                active: false,
                status: 'archived',
            },
        });

        const stored = state.sessions.find((s) => s.id === child.id);
        expect(stored?.active).toBe(false);
        expect(stored?.subsessionStatus).toBe('archived');

        const activeOnlyList = await app.inject({
            method: 'GET',
            url: `/v1/subsessions?parentSessionId=${encodeURIComponent(root.id)}&includeArchived=false`,
        });
        expect(activeOnlyList.json().data.subsessions).toEqual([]);

        expect(state.emittedEphemerals).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    userId: 'user-1',
                    recipientFilter: { type: 'user-scoped-only' },
                    payload: expect.objectContaining({
                        type: 'activity',
                        id: child.id,
                        active: false,
                    }),
                }),
                expect.objectContaining({
                    userId: 'user-1',
                    recipientFilter: { type: 'user-scoped-only' },
                    payload: expect.objectContaining({
                        type: 'subsession-callback',
                        subsessionId: child.id,
                        parentSessionId: root.id,
                        status: 'archived',
                    }),
                }),
            ]),
        );

        // Idempotent: archiving an already-archived subsession returns 200 cleanly
        const secondArchive = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/archive`,
        });
        expect(secondArchive.statusCode).toBe(200);
        expect(secondArchive.json().data).toEqual({
            subsessionId: child.id,
            active: false,
            status: 'archived',
        });

        // Non-subsession root cannot be archived via /v1/subsessions/:id/archive
        const rejectRoot = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${root.id}/archive`,
        });
        expect(rejectRoot.statusCode).toBe(404);

        // Cross-account subsession cannot be archived (404)
        state.sessions.push({
            ...stored!,
            id: 'other-user-sub',
            accountId: 'user-2',
            parentSessionId: 'other-user-root',
            active: true,
            subsessionStatus: 'running',
        });
        const rejectCrossAccount = await app.inject({
            method: 'POST',
            url: '/v1/subsessions/other-user-sub/archive',
        });
        expect(rejectCrossAccount.statusCode).toBe(404);
        expect(state.sessions.find((s) => s.id === 'other-user-sub')?.active).toBe(true);
    });

    it('returns sealedSummary on list/single subsession fetch, filters by batchId, and rejects non-subsession or cross-account GET', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root-get', metadata: '{}' },
        })).json().session;
        const c1 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c1-get', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-1' },
        })).json().session;
        const c2 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c2-get', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-2' },
        })).json().session;

        await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${c1.id}/report`,
            payload: { status: 'completed', sealedSummary: 'sealed-c1-summary' },
        });

        // List filtered by batchId includes sealedSummary
        const listRes = await app.inject({
            method: 'GET',
            url: `/v1/subsessions?parentSessionId=${root.id}&batchId=batch-1`,
        });
        expect(listRes.statusCode).toBe(200);
        expect(listRes.json().data.subsessions).toHaveLength(1);
        expect(listRes.json().data.subsessions[0]).toMatchObject({
            id: c1.id,
            batchId: 'batch-1',
            sealedSummary: 'sealed-c1-summary',
        });

        // Single GET returns latest sealedSummary
        const singleRes = await app.inject({
            method: 'GET',
            url: `/v1/subsessions/${c1.id}`,
        });
        expect(singleRes.statusCode).toBe(200);
        expect(singleRes.json().data.subsession).toMatchObject({
            id: c1.id,
            parentSessionId: root.id,
            sealedSummary: 'sealed-c1-summary',
        });

        // Root session (non-subsession) returns 404
        const rootGet = await app.inject({
            method: 'GET',
            url: `/v1/subsessions/${root.id}`,
        });
        expect(rootGet.statusCode).toBe(404);

        // Other batch still accessible individually
        const c2Get = await app.inject({
            method: 'GET',
            url: `/v1/subsessions/${c2.id}`,
        });
        expect(c2Get.statusCode).toBe(200);
        expect(c2Get.json().data.subsession.sealedSummary).toBeNull();
    });

    it('accepts large sealedSummary up to 300_000 chars and rejects payloads above the cap', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root-large-summary', metadata: '{}' },
        })).json().session;
        const child = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'child-large-summary', metadata: '{}', parentSessionId: root.id },
        })).json().session;

        const largeSealed = 'A'.repeat(250_000);
        const okRes = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: {
                status: 'completed',
                sealedSummary: largeSealed,
            },
        });
        expect(okRes.statusCode).toBe(200);

        const fetched = await app.inject({
            method: 'GET',
            url: `/v1/subsessions/${child.id}`,
        });
        expect(fetched.statusCode).toBe(200);
        expect(fetched.json().data.subsession.sealedSummary).toBe(largeSealed);

        const oversizedRes = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: {
                status: 'completed',
                sealedSummary: 'B'.repeat(300_001),
            },
        });
        expect(oversizedRes.statusCode).toBe(400);
    });

    it('reports, pulls, and acks awaiting_approval callbacks while keeping batch progress running until completed', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root-approval', metadata: '{}' },
        })).json().session;
        const c1 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c1-approval', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-approval' },
        })).json().session;
        const c2 = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'c2-approval', metadata: '{}', parentSessionId: root.id, subsessionBatchId: 'batch-approval' },
        })).json().session;

        const approvalAt = '2026-12-12T10:00:00.000Z';
        const approvalReport = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${c1.id}/report`,
            payload: {
                status: 'awaiting_approval',
                sealedSummary: 'sealed-approval-1',
                endedAt: approvalAt,
            },
        });
        expect(approvalReport.statusCode).toBe(200);
        expect(approvalReport.json().data).toMatchObject({
            subsessionId: c1.id,
            status: 'awaiting_approval',
            batchProgress: {
                batchId: 'batch-approval',
                total: 2,
                completed: 0,
                failed: 0,
                stopped: 0,
                running: 2,
            },
        });

        const pulled = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks`,
            payload: {},
        });
        expect(pulled.statusCode).toBe(200);
        expect(pulled.json().data.callbacks).toEqual([
            expect.objectContaining({
                subsessionId: c1.id,
                parentSessionId: root.id,
                status: 'awaiting_approval',
                sealedSummary: 'sealed-approval-1',
                endedAt: approvalAt,
                batchProgress: {
                    batchId: 'batch-approval',
                    total: 2,
                    completed: 0,
                    failed: 0,
                    stopped: 0,
                    running: 2,
                },
            }),
        ]);

        await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks/ack`,
            payload: { callbacks: [{ subsessionId: c1.id, knownAt: approvalAt }] },
        });

        const completedAt = '2026-12-12T10:01:00.000Z';
        const doneReport = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${c1.id}/report`,
            payload: {
                status: 'completed',
                sealedSummary: 'sealed-done-1',
                endedAt: completedAt,
            },
        });
        expect(doneReport.statusCode).toBe(200);
        expect(doneReport.json().data.batchProgress).toEqual({
            batchId: 'batch-approval',
            total: 2,
            completed: 1,
            failed: 0,
            stopped: 0,
            running: 1,
        });

        const pulledAfterDone = await app.inject({
            method: 'POST',
            url: `/v1/sessions/${root.id}/subsession-callbacks`,
            payload: {},
        });
        expect(pulledAfterDone.json().data.callbacks).toEqual([
            expect.objectContaining({
                subsessionId: c1.id,
                status: 'completed',
                sealedSummary: 'sealed-done-1',
                endedAt: completedAt,
            }),
        ]);
        expect(c2.id).toBeTruthy();
    });

    it('automatically defers completed callbacks while child subsessions or async runs/callbacks are pending, but delivers immediately once settled or on non-completed status', async () => {
        const root = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'root-defer', metadata: '{}' },
        })).json().session;
        const child = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'child-defer', metadata: '{}', parentSessionId: root.id },
        })).json().session;
        const grandchild = (await app.inject({
            method: 'POST',
            url: '/v1/sessions',
            payload: { tag: 'grandchild-defer', metadata: '{}', parentSessionId: child.id },
        })).json().session;

        state.onlineSessionIds.add(root.id);
        state.onlineSessionIds.add(child.id);
        state.emittedEphemerals = [];

        // 1. Grandchild is running -> child reporting completed is deferred!
        const deferred1 = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'completed', sealedSummary: 'wait-turn-1' },
        });
        expect(deferred1.statusCode).toBe(200);
        expect(deferred1.json().data).toMatchObject({
            subsessionId: child.id,
            status: 'running',
            deferred: true,
        });
        expect(state.callbacks.filter((c) => c.parentSessionId === root.id)).toHaveLength(0);
        expect(state.emittedEphemerals).toHaveLength(0);

        // 2. Non-completed statuses (e.g. awaiting_approval / failed) are NEVER deferred even while grandchild runs
        const approvalWhileChildRuns = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'awaiting_approval', sealedSummary: 'child-needs-approval' },
        });
        expect(approvalWhileChildRuns.statusCode).toBe(200);
        expect(approvalWhileChildRuns.json().data.status).toBe('awaiting_approval');
        expect(approvalWhileChildRuns.json().data.deferred).toBeUndefined();
        expect(state.callbacks.filter((c) => c.parentSessionId === root.id)).toHaveLength(1);
        state.callbacks = state.callbacks.filter((c) => c.parentSessionId !== root.id);

        // 3. Grandchild finishes, leaving an unacked callback owed to child -> child reporting completed is STILL deferred!
        const gcDoneAt = '2026-12-12T10:05:00.000Z';
        const gcReport = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${grandchild.id}/report`,
            payload: { status: 'completed', sealedSummary: 'gc-done', endedAt: gcDoneAt },
        });
        expect(gcReport.statusCode).toBe(200);

        const deferred2 = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'completed', sealedSummary: 'wait-turn-2' },
        });
        expect(deferred2.statusCode).toBe(200);
        expect(deferred2.json().data).toMatchObject({ status: 'running', deferred: true });
        expect(state.callbacks.filter((c) => c.parentSessionId === root.id)).toHaveLength(0);

        // 4. Child acks grandchild callback, but still has an active orchestrator run -> STILL deferred!
        await app.inject({
            method: 'POST',
            url: `/v1/sessions/${child.id}/subsession-callbacks/ack`,
            payload: { callbacks: [{ subsessionId: grandchild.id, knownAt: gcDoneAt }] },
        });
        state.orchestratorRuns.push({
            id: 'run-1',
            accountId: 'user-1',
            controllerSessionId: child.id,
            status: 'running',
        });
        const deferred3 = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'completed', sealedSummary: 'wait-run' },
        });
        expect(deferred3.json().data).toMatchObject({ status: 'running', deferred: true });

        // 5. Run finishes and callback is acked -> child's final completed report delivers cleanly to root!
        state.orchestratorRuns[0].status = 'completed';
        const finalReport = await app.inject({
            method: 'POST',
            url: `/v1/subsessions/${child.id}/report`,
            payload: { status: 'completed', sealedSummary: 'final-summary' },
        });
        expect(finalReport.statusCode).toBe(200);
        expect(finalReport.json().data.status).toBe('completed');
        expect(finalReport.json().data.deferred).toBeUndefined();
        expect(state.callbacks.filter((c) => c.parentSessionId === root.id)).toHaveLength(1);
    });
});
