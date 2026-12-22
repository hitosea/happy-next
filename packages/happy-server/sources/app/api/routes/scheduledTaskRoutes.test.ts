import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';

const {
    taskStore,
    runStore,
    machineStore,
    sessionStore,
    dbMock,
    resetState,
} = vi.hoisted(() => {
    const taskStore: any[] = [];
    const runStore: any[] = [];
    const machineStore: Array<{ id: string; accountId: string }> = [];
    const sessionStore: Array<{ id: string; accountId: string }> = [];

    const sortRuns = (list: any[], orderBy: any): any[] => {
        if (!orderBy) return list;
        const specs = Array.isArray(orderBy) ? orderBy : [orderBy];
        return [...list].sort((a, b) => {
            for (const spec of specs) {
                const [field, dir] = Object.entries(spec)[0] as [string, 'asc' | 'desc'];
                const av = a[field] instanceof Date ? a[field].getTime() : a[field];
                const bv = b[field] instanceof Date ? b[field].getTime() : b[field];
                if (av === bv) continue;
                const cmp = av < bv ? -1 : 1;
                return dir === 'desc' ? -cmp : cmp;
            }
            return 0;
        });
    };

    const dbMock = {
        machine: {
            findUnique: vi.fn(async (args: any) => {
                const key = args?.where?.accountId_id;
                if (!key) return null;
                return machineStore.find((m) => m.accountId === key.accountId && m.id === key.id) ?? null;
            }),
        },
        session: {
            findFirst: vi.fn(async (args: any) => {
                return sessionStore.find(
                    (s) => s.id === args?.where?.id && s.accountId === args?.where?.accountId,
                ) ?? null;
            }),
        },
        scheduledTask: {
            create: vi.fn(async (args: any) => {
                const now = new Date('2026-12-01T00:00:00.000Z');
                const created = {
                    id: args.data.id ?? `task_${taskStore.length + 1}`,
                    lastRunAt: null,
                    lastRunStatus: null,
                    lastViewedAt: null,
                    createdAt: now,
                    updatedAt: now,
                    ...args.data,
                };
                taskStore.push(created);
                return created;
            }),
            update: vi.fn(async (args: any) => {
                const idx = taskStore.findIndex((t) => t.id === args?.where?.id);
                if (idx === -1) throw new Error('Not found');
                taskStore[idx] = {
                    ...taskStore[idx],
                    ...args.data,
                    updatedAt: args.data.updatedAt ?? new Date('2026-12-01T00:01:00.000Z'),
                };
                return taskStore[idx];
            }),
            findFirst: vi.fn(async (args: any) => {
                const task = taskStore.find(
                    (t) => t.id === args?.where?.id && t.accountId === args?.where?.accountId,
                );
                if (!task) return null;
                const taskRuns = runStore.filter((r) => r.taskId === task.id);
                const result: any = { ...task };
                if (args?.include?.runs) {
                    const sorted = sortRuns(taskRuns, args.include.runs.orderBy);
                    const take = args.include.runs.take;
                    result.runs = take !== undefined ? sorted.slice(0, take) : sorted;
                }
                if (args?.include?._count?.select?.runs) {
                    result._count = { runs: taskRuns.length };
                }
                return result;
            }),
            findMany: vi.fn(async (args: any) => {
                const where = args?.where ?? {};
                return taskStore
                    .filter((t) => {
                        if (where.accountId && t.accountId !== where.accountId) return false;
                        if (where.lastRunAt?.not === null && t.lastRunAt === null) return false;
                        if (where.id?.in && !where.id.in.includes(t.id)) return false;
                        return true;
                    })
                    .map((t) => ({ ...t }));
            }),
        },
        scheduledTaskRun: {
            findMany: vi.fn(async (args: any) => {
                let list = runStore.filter((r) => !args?.where?.taskId || r.taskId === args.where.taskId);
                list = sortRuns(list, args?.orderBy);
                let startIdx = 0;
                if (args?.cursor?.id) {
                    const cursorIdx = list.findIndex((r) => r.id === args.cursor.id);
                    if (cursorIdx === -1) return [];
                    startIdx = cursorIdx + (args.skip ?? 0);
                } else if (args?.skip) {
                    startIdx = args.skip;
                }
                const take = args?.take;
                return take !== undefined ? list.slice(startIdx, startIdx + take) : list.slice(startIdx);
            }),
        },
    };

    const resetState = () => {
        taskStore.length = 0;
        runStore.length = 0;
        machineStore.length = 0;
        sessionStore.length = 0;
        dbMock.machine.findUnique.mockClear();
        dbMock.session.findFirst.mockClear();
        dbMock.scheduledTask.create.mockClear();
        dbMock.scheduledTask.update.mockClear();
        dbMock.scheduledTask.findFirst.mockClear();
        dbMock.scheduledTask.findMany.mockClear();
        dbMock.scheduledTaskRun.findMany.mockClear();
    };

    return { taskStore, runStore, machineStore, sessionStore, dbMock, resetState };
});

vi.mock('@/storage/db', () => ({ db: dbMock }));
vi.mock('@/app/api/socket/rpcRegistry', () => ({
    hasUserRpcMethod: vi.fn(() => true),
}));
vi.mock('@/app/scheduledTasks/scheduler', () => ({
    dispatchScheduledTaskRun: vi.fn(),
    sendScheduledTaskCancelRpc: vi.fn(),
}));
vi.mock('@/app/events/eventRouter', () => ({
    buildScheduledTaskUpdatedEphemeral: vi.fn((taskId: string, action: string, extra?: { lastViewedAt?: string }) => ({
        type: 'scheduled-task-updated',
        taskId,
        action,
        ...(extra?.lastViewedAt ? { lastViewedAt: extra.lastViewedAt } : {}),
    })),
    buildScheduledTaskRunUpdatedEphemeral: vi.fn((taskId: string, runId: string, status: string, sessionId?: string | null) => ({ type: 'scheduled-task-run-updated', taskId, runId, status, sessionId })),
    eventRouter: {
        emitEphemeral: vi.fn(),
    },
}));
vi.mock('@/app/scheduledTasks/notify', () => ({
    sendScheduledTaskErrorPush: vi.fn(),
}));

import { scheduledTaskRoutes } from './scheduledTaskRoutes';

function makeTask(id = 'task_1') {
    const now = new Date('2026-12-01T00:00:00.000Z');
    return {
        id,
        accountId: 'acc_1',
        machineId: 'machine_1',
        enabled: true,
        scheduleKind: 'interval',
        scheduleSpec: { kind: 'interval', everyMinutes: 15 },
        timezone: 'UTC',
        nextRunAt: now,
        lastRunAt: null,
        lastRunStatus: null,
        lastViewedAt: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'skip',
        offlineGraceSec: 3600,
        timeoutSec: 3600,
        notifyPolicy: 'on_error',
        sessionMode: 'new',
        reuseSessionId: null,
        externalSource: null,
        externalResourceId: null,
        sealedPayload: 'e2e1:abc',
        payloadVersion: 1,
        createdAt: now,
        updatedAt: now,
    };
}

function makeRun(id: string, createdAt: Date, taskId = 'task_1') {
    return {
        id,
        taskId,
        accountId: 'acc_1',
        machineId: 'machine_1',
        triggerType: 'scheduled',
        scheduledFor: createdAt,
        status: 'succeeded',
        dispatchToken: `tok_${id}`,
        sessionId: null,
        startedAt: createdAt,
        finishedAt: createdAt,
        errorCode: null,
        sealedResult: null,
        createdAt,
        updatedAt: createdAt,
    };
}

describe('scheduledTaskRoutes runs pagination', () => {
    let app: ReturnType<typeof fastify>;

    beforeEach(async () => {
        resetState();
        app = fastify();
        app.setValidatorCompiler(validatorCompiler);
        app.setSerializerCompiler(serializerCompiler);
        app.decorate('authenticate', async (request: any) => {
            request.userId = 'acc_1';
        });
        scheduledTaskRoutes(app as unknown as Fastify);
        await app.ready();
    });

    afterEach(async () => {
        await app.close();
    });

    it('GET /v1/scheduled-tasks/:id returns 10 runs by default with pagination metadata and total count', async () => {
        taskStore.push(makeTask('task_1'));
        const base = new Date('2026-12-01T00:00:00.000Z').getTime();
        for (let i = 1; i <= 25; i += 1) {
            runStore.push(makeRun(`run_${String(i).padStart(2, '0')}`, new Date(base + i * 60_000)));
        }

        const res = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks/task_1',
        });

        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.runs).toHaveLength(10);
        expect(body.runs[0].id).toBe('run_25');
        expect(body.runs[9].id).toBe('run_16');
        expect(body.runsHasMore).toBe(true);
        expect(body.runsNextCursor).toBe('run_16');
        expect(body.runsTotalCount).toBe(25);
    });

    it('GET /v1/scheduled-tasks/:id/runs paginates cleanly with stable createdAt + id ordering', async () => {
        taskStore.push(makeTask('task_1'));
        const sharedTs = new Date('2026-12-01T10:00:00.000Z');
        const olderTs = new Date('2026-12-01T09:00:00.000Z');
        runStore.push(
            makeRun('run_a', sharedTs),
            makeRun('run_c', sharedTs),
            makeRun('run_b', sharedTs),
            makeRun('run_old_2', olderTs),
            makeRun('run_old_1', olderTs),
        );

        const page1 = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks/task_1/runs?limit=2',
        });
        expect(page1.statusCode).toBe(200);
        const body1 = page1.json();
        expect(body1.runs.map((r: any) => r.id)).toEqual(['run_c', 'run_b']);
        expect(body1.hasMore).toBe(true);
        expect(body1.nextCursor).toBe('run_b');

        const page2 = await app.inject({
            method: 'GET',
            url: `/v1/scheduled-tasks/task_1/runs?limit=2&beforeId=${body1.nextCursor}`,
        });
        expect(page2.statusCode).toBe(200);
        const body2 = page2.json();
        expect(body2.runs.map((r: any) => r.id)).toEqual(['run_a', 'run_old_2']);
        expect(body2.hasMore).toBe(true);
        expect(body2.nextCursor).toBe('run_old_2');

        const page3 = await app.inject({
            method: 'GET',
            url: `/v1/scheduled-tasks/task_1/runs?limit=2&beforeId=${body2.nextCursor}`,
        });
        expect(page3.statusCode).toBe(200);
        const body3 = page3.json();
        expect(body3.runs.map((r: any) => r.id)).toEqual(['run_old_1']);
        expect(body3.hasMore).toBe(false);
        expect(body3.nextCursor).toBeNull();
    });

    it('POST /v1/scheduled-tasks validates reuseSessionId ownership and clears it for new sessionMode', async () => {
        machineStore.push({ id: 'machine_1', accountId: 'acc_1' });
        sessionStore.push(
            { id: 'sess_own', accountId: 'acc_1' },
            { id: 'sess_other', accountId: 'acc_2' },
        );

        const rejected = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks',
            payload: {
                machineId: 'machine_1',
                scheduleSpec: { kind: 'interval', everyMinutes: 30 },
                timezone: 'UTC',
                sessionMode: 'reuse',
                reuseSessionId: 'sess_other',
                sealedPayload: 'e2e1:abc',
            },
        });
        expect(rejected.statusCode).toBe(404);

        const accepted = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks',
            payload: {
                machineId: 'machine_1',
                scheduleSpec: { kind: 'interval', everyMinutes: 30 },
                timezone: 'UTC',
                sessionMode: 'reuse',
                reuseSessionId: 'sess_own',
                sealedPayload: 'e2e1:abc',
            },
        });
        expect(accepted.statusCode).toBe(201);
        expect(accepted.json().task.reuseSessionId).toBe('sess_own');

        const clearedForNewMode = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks',
            payload: {
                machineId: 'machine_1',
                scheduleSpec: { kind: 'interval', everyMinutes: 30 },
                timezone: 'UTC',
                sessionMode: 'new',
                reuseSessionId: 'sess_own',
                sealedPayload: 'e2e1:abc',
            },
        });
        expect(clearedForNewMode.statusCode).toBe(201);
        expect(clearedForNewMode.json().task.reuseSessionId).toBeNull();
    });

    it('PATCH /v1/scheduled-tasks/:id clears reuseSessionId when switching to new and validates ownership', async () => {
        sessionStore.push({ id: 'sess_own', accountId: 'acc_1' });
        taskStore.push({ ...makeTask('task_reuse'), sessionMode: 'reuse', reuseSessionId: 'sess_own' });

        const invalidRebind = await app.inject({
            method: 'PATCH',
            url: '/v1/scheduled-tasks/task_reuse',
            payload: {
                reuseSessionId: 'sess_missing',
            },
        });
        expect(invalidRebind.statusCode).toBe(404);

        const switchedToNew = await app.inject({
            method: 'PATCH',
            url: '/v1/scheduled-tasks/task_reuse',
            payload: {
                sessionMode: 'new',
            },
        });
        expect(switchedToNew.statusCode).toBe(200);
        expect(switchedToNew.json().task.sessionMode).toBe('new');
        expect(switchedToNew.json().task.reuseSessionId).toBeNull();
    });

    it('POST /v1/scheduled-tasks/:id/viewed records monotonic lastViewedAt without changing updatedAt and broadcasts update', async () => {
        const originalUpdatedAt = new Date('2026-12-01T00:00:00.000Z');
        const futureLastRunAt = new Date(Date.now() + 60_000);
        taskStore.push({
            ...makeTask('task_view'),
            lastRunAt: futureLastRunAt,
            lastRunStatus: 'succeeded',
            lastViewedAt: null,
            updatedAt: originalUpdatedAt,
        });

        const { eventRouter } = await import('@/app/events/eventRouter');
        vi.mocked(eventRouter.emitEphemeral).mockClear();

        const first = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks/task_view/viewed',
        });
        expect(first.statusCode).toBe(200);
        const firstBody = first.json();
        expect(firstBody.taskId).toBe('task_view');
        expect(firstBody.lastViewedAt).toBe(futureLastRunAt.toISOString());
        expect(taskStore[0].updatedAt).toEqual(originalUpdatedAt);
        expect(eventRouter.emitEphemeral).toHaveBeenCalledWith(expect.objectContaining({
            userId: 'acc_1',
            payload: {
                type: 'scheduled-task-updated',
                taskId: 'task_view',
                action: 'updated',
                lastViewedAt: futureLastRunAt.toISOString(),
            },
        }));

        // Second call while existing lastViewedAt >= max(now, lastRunAt) is a no-op
        dbMock.scheduledTask.update.mockClear();
        vi.mocked(eventRouter.emitEphemeral).mockClear();
        const second = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks/task_view/viewed',
        });
        expect(second.statusCode).toBe(200);
        expect(second.json().lastViewedAt).toBe(futureLastRunAt.toISOString());
        expect(dbMock.scheduledTask.update).not.toHaveBeenCalled();
        expect(eventRouter.emitEphemeral).not.toHaveBeenCalled();

        // Non-existent / other account task returns 404
        const missing = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks/task_missing/viewed',
        });
        expect(missing.statusCode).toBe(404);
    });

    it('POST /v1/scheduled-tasks/viewed-all marks unread terminal tasks viewed, skips running/already-viewed, preserves updatedAt', async () => {
        const originalUpdatedAt = new Date('2026-12-01T00:00:00.000Z');
        const runTime = new Date('2026-12-20T10:00:00.000Z');
        const futureRunTime = new Date(Date.now() + 60_000);
        taskStore.push(
            {
                ...makeTask('task_unread_ok'),
                lastRunAt: runTime,
                lastRunStatus: 'succeeded',
                lastViewedAt: null,
                updatedAt: originalUpdatedAt,
            },
            {
                ...makeTask('task_unread_err'),
                lastRunAt: futureRunTime,
                lastRunStatus: 'failed',
                lastViewedAt: new Date(runTime.getTime() - 1000),
                updatedAt: originalUpdatedAt,
            },
            {
                ...makeTask('task_running'),
                lastRunAt: runTime,
                lastRunStatus: 'running',
                lastViewedAt: null,
                updatedAt: originalUpdatedAt,
            },
            {
                ...makeTask('task_already_read'),
                lastRunAt: runTime,
                lastRunStatus: 'succeeded',
                lastViewedAt: runTime,
                updatedAt: originalUpdatedAt,
            },
            {
                ...makeTask('task_other_account'),
                accountId: 'acc_2',
                lastRunAt: runTime,
                lastRunStatus: 'succeeded',
                lastViewedAt: null,
                updatedAt: originalUpdatedAt,
            },
        );

        const { eventRouter } = await import('@/app/events/eventRouter');
        vi.mocked(eventRouter.emitEphemeral).mockClear();

        const res = await app.inject({
            method: 'POST',
            url: '/v1/scheduled-tasks/viewed-all',
            payload: {},
        });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.updated).toHaveLength(2);
        expect(body.updated.map((u: any) => u.taskId)).toEqual(['task_unread_ok', 'task_unread_err']);
        expect(body.updated[1].lastViewedAt).toBe(futureRunTime.toISOString());

        // Preserves updatedAt and leaves running / other account untouched
        expect(taskStore[0].updatedAt).toEqual(originalUpdatedAt);
        expect(taskStore[1].updatedAt).toEqual(originalUpdatedAt);
        expect(taskStore[2].lastViewedAt).toBeNull();
        expect(taskStore[4].lastViewedAt).toBeNull();
        expect(eventRouter.emitEphemeral).toHaveBeenCalledTimes(2);
    });
});
