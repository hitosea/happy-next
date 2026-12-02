import fastify from 'fastify';
import { serializerCompiler, validatorCompiler } from 'fastify-type-provider-zod';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';

const {
    taskStore,
    runStore,
    dbMock,
    resetState,
} = vi.hoisted(() => {
    const taskStore: any[] = [];
    const runStore: any[] = [];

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
        scheduledTask: {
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
        dbMock.scheduledTask.findFirst.mockClear();
        dbMock.scheduledTaskRun.findMany.mockClear();
    };

    return { taskStore, runStore, dbMock, resetState };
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
});
