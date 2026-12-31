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
    dispatchState,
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
                let list = taskStore.filter((t) => {
                    if (where.accountId && t.accountId !== where.accountId) return false;
                    if (where.machineId && t.machineId !== where.machineId) return false;
                    if (where.externalSource && t.externalSource !== where.externalSource) return false;
                    if (where.externalResourceId && t.externalResourceId !== where.externalResourceId) return false;
                    if (where.reuseSessionId && t.reuseSessionId !== where.reuseSessionId) return false;
                    if (typeof where.enabled === 'boolean' && t.enabled !== where.enabled) return false;
                    if (where.scheduleKind && t.scheduleKind !== where.scheduleKind) return false;
                    if (where.lastRunAt?.not === null && t.lastRunAt === null) return false;
                    if (where.id?.in && !where.id.in.includes(t.id)) return false;
                    if (Array.isArray(where.OR)) {
                        const matched = where.OR.some((clause: any) => {
                            if (clause.updatedAt?.lt instanceof Date) {
                                return t.updatedAt.getTime() < clause.updatedAt.lt.getTime();
                            }
                            if (clause.updatedAt instanceof Date && typeof clause.id?.lt === 'string') {
                                return t.updatedAt.getTime() === clause.updatedAt.getTime() && t.id < clause.id.lt;
                            }
                            return false;
                        });
                        if (!matched) return false;
                    }
                    return true;
                });
                list = sortRuns(list, args?.orderBy);
                if (args?.take !== undefined) {
                    list = list.slice(0, args.take);
                }
                return list.map((t) => ({ ...t }));
            }),
        },
        scheduledTaskRun: {
            create: vi.fn(async (args: any) => {
                const now = new Date('2026-12-01T00:00:00.000Z');
                const created = {
                    id: `run_${runStore.length + 1}`,
                    sessionId: null,
                    startedAt: null,
                    finishedAt: null,
                    errorCode: null,
                    sealedResult: null,
                    createdAt: now,
                    updatedAt: now,
                    ...args.data,
                };
                runStore.push(created);
                return created;
            }),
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

    // Not a vi.fn(): vitest would handle the rejections of the promises it returns
    const dispatchState = { dispatch: async (): Promise<void> => {} };

    const resetState = () => {
        dispatchState.dispatch = async () => {};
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
        dbMock.scheduledTaskRun.create.mockClear();
        dbMock.scheduledTaskRun.findMany.mockClear();
    };

    return { taskStore, runStore, machineStore, sessionStore, dbMock, dispatchState, resetState };
});

vi.mock('@/storage/db', () => ({ db: dbMock }));
vi.mock('@/app/api/socket/rpcRegistry', () => ({
    hasUserRpcMethod: vi.fn(() => true),
}));
vi.mock('@/app/scheduledTasks/scheduler', () => ({
    dispatchScheduledTaskRun: () => dispatchState.dispatch(),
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

vi.mock('@/utils/log', () => ({ log: vi.fn(), warn: vi.fn() }));

import { log } from '@/utils/log';
import { collectUnhandledRejections } from '@/utils/testing/collectUnhandledRejections';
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

    it('GET /v1/scheduled-tasks paginates by enabled flag with stable updatedAt + id keyset cursor', async () => {
        const t1 = new Date('2026-12-01T10:00:00.000Z');
        const t2 = new Date('2026-12-02T10:00:00.000Z');
        taskStore.push(
            { ...makeTask('task_e1'), enabled: true, updatedAt: t1 },
            { ...makeTask('task_e2'), enabled: true, updatedAt: t2 },
            { ...makeTask('task_e3'), enabled: true, updatedAt: t2 },
            { ...makeTask('task_e4'), enabled: true, updatedAt: new Date('2026-12-03T10:00:00.000Z') },
            { ...makeTask('task_i1'), enabled: false, updatedAt: new Date('2026-12-04T10:00:00.000Z') },
            { ...makeTask('task_other'), accountId: 'acc_2', enabled: true, updatedAt: new Date('2026-12-05T10:00:00.000Z') },
        );

        const page1 = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?enabled=true&limit=2',
        });
        expect(page1.statusCode).toBe(200);
        const body1 = page1.json();
        expect(body1.tasks.map((t: any) => t.id)).toEqual(['task_e4', 'task_e3']);
        expect(body1.hasMore).toBe(true);
        expect(typeof body1.nextCursor).toBe('string');

        const page2 = await app.inject({
            method: 'GET',
            url: `/v1/scheduled-tasks?enabled=true&limit=2&beforeCursor=${encodeURIComponent(body1.nextCursor)}`,
        });
        expect(page2.statusCode).toBe(200);
        const body2 = page2.json();
        expect(body2.tasks.map((t: any) => t.id)).toEqual(['task_e2', 'task_e1']);
        expect(body2.hasMore).toBe(false);
        expect(body2.nextCursor).toBeNull();

        const inactive = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?enabled=false&limit=30',
        });
        expect(inactive.statusCode).toBe(200);
        expect(inactive.json().tasks.map((t: any) => t.id)).toEqual(['task_i1']);
        expect(inactive.json().hasMore).toBe(false);

        const invalid = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?enabled=true&limit=2&beforeCursor=not-a-cursor',
        });
        expect(invalid.statusCode).toBe(400);

        const all = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks',
        });
        expect(all.statusCode).toBe(200);
        expect(all.json().tasks).toHaveLength(5);
        expect(all.json().hasMore).toBe(false);
    });

    it('GET /v1/scheduled-tasks supports reuseSessionId filter', async () => {
        taskStore.push(
            { ...makeTask('task_bound'), sessionMode: 'reuse', reuseSessionId: 'sess_1' },
            { ...makeTask('task_other_sess'), sessionMode: 'reuse', reuseSessionId: 'sess_2' },
        );

        const res = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?reuseSessionId=sess_1',
        });
        expect(res.statusCode).toBe(200);
        expect(res.json().tasks.map((t: any) => t.id)).toEqual(['task_bound']);
    });

    it('GET /v1/scheduled-tasks/summary aggregates counts, dot severity, unreadCount, and pendingReuseSessionIds', async () => {
        const runTime = new Date('2026-12-20T10:00:00.000Z');
        taskStore.push(
            {
                ...makeTask('t_ok_unread'),
                enabled: true,
                nextRunAt: new Date('2026-12-21T10:00:00.000Z'),
                reuseSessionId: 'sess_pending',
                lastRunAt: runTime,
                lastRunStatus: 'succeeded',
                lastViewedAt: null,
            },
            {
                ...makeTask('t_running'),
                enabled: true,
                nextRunAt: null,
                reuseSessionId: 'sess_no_next',
                lastRunAt: runTime,
                lastRunStatus: 'running',
                lastViewedAt: null,
            },
            {
                ...makeTask('t_warn_unread'),
                enabled: false,
                nextRunAt: null,
                lastRunAt: runTime,
                lastRunStatus: 'skipped_offline',
                lastViewedAt: new Date(runTime.getTime() - 1000),
            },
            {
                ...makeTask('t_read_err'),
                enabled: false,
                nextRunAt: null,
                lastRunAt: runTime,
                lastRunStatus: 'failed',
                lastViewedAt: runTime,
            },
            {
                ...makeTask('t_other_account'),
                accountId: 'acc_2',
                enabled: true,
                lastRunAt: runTime,
                lastRunStatus: 'failed',
                lastViewedAt: null,
            },
        );

        const res = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks/summary',
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
            enabledCount: 2,
            inactiveCount: 2,
            inactiveCompletedCount: 0,
            inactivePausedCount: 2,
            unreadCount: 2,
            dot: 'warning',
            enabledDot: 'running',
            inactiveDot: 'warning',
            hasRunning: true,
            pendingReuseSessionIds: ['sess_pending'],
        });
    });

    it('GET /v1/scheduled-tasks/summary and GET /v1/scheduled-tasks separate inactive completed vs paused tasks', async () => {
        const pastRunAt = new Date(Date.now() - 3_600_000).toISOString();
        const futureRunAt = new Date(Date.now() + 86_400_000).toISOString();
        taskStore.push(
            {
                ...makeTask('t_once_done_1'),
                enabled: false,
                scheduleKind: 'once',
                scheduleSpec: { kind: 'once', runAt: pastRunAt },
                updatedAt: new Date('2026-12-10T10:00:00.000Z'),
            },
            {
                ...makeTask('t_once_done_2'),
                enabled: false,
                scheduleKind: 'once',
                scheduleSpec: { kind: 'once', runAt: pastRunAt },
                updatedAt: new Date('2026-12-09T10:00:00.000Z'),
            },
            {
                ...makeTask('t_once_paused_future'),
                enabled: false,
                scheduleKind: 'once',
                scheduleSpec: { kind: 'once', runAt: futureRunAt },
                updatedAt: new Date('2026-12-08T10:00:00.000Z'),
            },
            {
                ...makeTask('t_recurring_paused'),
                enabled: false,
                scheduleKind: 'daily',
                scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
                updatedAt: new Date('2026-12-07T10:00:00.000Z'),
            },
            {
                ...makeTask('t_active'),
                enabled: true,
                scheduleKind: 'daily',
                scheduleSpec: { kind: 'daily', hour: 10, minute: 0 },
                updatedAt: new Date('2026-12-11T10:00:00.000Z'),
            },
        );

        const summaryRes = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks/summary',
        });
        expect(summaryRes.statusCode).toBe(200);
        expect(summaryRes.json()).toMatchObject({
            enabledCount: 1,
            inactiveCount: 4,
            inactiveCompletedCount: 2,
            inactivePausedCount: 2,
        });

        const completedPage1 = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?enabled=false&inactiveKind=completed&limit=1',
        });
        expect(completedPage1.statusCode).toBe(200);
        expect(completedPage1.json().tasks.map((t: any) => t.id)).toEqual(['t_once_done_1']);
        expect(completedPage1.json().hasMore).toBe(true);

        const completedPage2 = await app.inject({
            method: 'GET',
            url: `/v1/scheduled-tasks?enabled=false&inactiveKind=completed&limit=1&beforeCursor=${encodeURIComponent(completedPage1.json().nextCursor)}`,
        });
        expect(completedPage2.statusCode).toBe(200);
        expect(completedPage2.json().tasks.map((t: any) => t.id)).toEqual(['t_once_done_2']);
        expect(completedPage2.json().hasMore).toBe(false);

        const pausedRes = await app.inject({
            method: 'GET',
            url: '/v1/scheduled-tasks?enabled=false&inactiveKind=paused&limit=10',
        });
        expect(pausedRes.statusCode).toBe(200);
        expect(pausedRes.json().tasks.map((t: any) => t.id)).toEqual(['t_once_paused_future', 't_recurring_paused']);
        expect(pausedRes.json().hasMore).toBe(false);
    });

    it('POST /v1/scheduled-tasks/:id/trigger logs a failed background dispatch instead of leaving the rejection unhandled', async () => {
        taskStore.push(makeTask('task_1'));
        dispatchState.dispatch = async () => {
            throw new Error("Can't reach database server");
        };
        let statusCode: number | undefined;

        const unhandled = await collectUnhandledRejections(async () => {
            const res = await app.inject({
                method: 'POST',
                url: '/v1/scheduled-tasks/task_1/trigger',
                payload: { manualTriggerSeal: 'e2e1:abc' },
            });
            statusCode = res.statusCode;
        });

        expect(statusCode).toBe(202);
        expect(unhandled).toEqual([]);
        expect(log).toHaveBeenCalledWith(
            expect.objectContaining({ level: 'error', taskId: 'task_1', runId: 'run_1' }),
            expect.stringContaining("Can't reach database server"),
        );
    });
});
