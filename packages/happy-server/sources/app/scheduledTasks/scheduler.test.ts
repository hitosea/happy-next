import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    tasks,
    runs,
    sessions,
    rpcMethods,
    invokeUserRpcMock,
    hasUserRpcMethodMock,
    emitEphemeralMock,
    dbMock,
    resetState,
} = vi.hoisted(() => {
    const tasks: any[] = [];
    const runs: any[] = [];
    const sessions: any[] = [];
    const rpcMethods = new Set<string>();

    const invokeUserRpcMock = vi.fn(async (): Promise<Record<string, unknown>> => ({ accepted: true }));
    const hasUserRpcMethodMock = vi.fn((_userId: string, method: string) => rpcMethods.has(method));
    const emitEphemeralMock = vi.fn();

    let runSeq = 1;

    const resetState = () => {
        tasks.length = 0;
        runs.length = 0;
        sessions.length = 0;
        rpcMethods.clear();
        runSeq = 1;
        invokeUserRpcMock.mockReset().mockResolvedValue({ accepted: true });
        hasUserRpcMethodMock.mockClear();
        emitEphemeralMock.mockClear();
    };

    const matchesStatus = (status: string, filter: any): boolean => {
        if (typeof filter === 'string') return status === filter;
        if (filter && Array.isArray(filter.in)) return filter.in.includes(status);
        return true;
    };

    const dbMock = {
        scheduledTask: {
            findMany: vi.fn(async (args: any) => {
                const now = args?.where?.nextRunAt?.lte as Date | undefined;
                return tasks.filter((t) => (
                    (args?.where?.enabled === undefined || t.enabled === args.where.enabled)
                    && (!now || (t.nextRunAt && t.nextRunAt.getTime() <= now.getTime()))
                ));
            }),
            updateMany: vi.fn(async (args: any) => {
                let count = 0;
                for (const t of tasks) {
                    if (args.where.id && t.id !== args.where.id) continue;
                    if (args.where.enabled !== undefined && t.enabled !== args.where.enabled) continue;
                    if (args.where.nextRunAt && (!t.nextRunAt || t.nextRunAt.getTime() !== args.where.nextRunAt.getTime())) continue;
                    Object.assign(t, args.data);
                    count += 1;
                }
                return { count };
            }),
            update: vi.fn(async (args: any) => {
                const t = tasks.find((row) => row.id === args.where.id);
                if (!t) throw new Error('Task not found');
                Object.assign(t, args.data);
                return t;
            }),
        },
        scheduledTaskRun: {
            findFirst: vi.fn(async (args: any) => {
                return runs.find((r) => (
                    (!args.where.taskId || r.taskId === args.where.taskId)
                    && (!args.where.id?.not || r.id !== args.where.id.not)
                    && matchesStatus(r.status, args.where.status)
                )) ?? null;
            }),
            findMany: vi.fn(async (args: any) => {
                return runs
                    .filter((r) => {
                        if (!matchesStatus(r.status, args?.where?.status)) return false;
                        if (args?.where?.updatedAt?.lte && r.updatedAt.getTime() > args.where.updatedAt.lte.getTime()) return false;
                        if (args?.where?.startedAt?.not === null && r.startedAt === null) return false;
                        return true;
                    })
                    .map((r) => ({
                        ...r,
                        task: tasks.find((t) => t.id === r.taskId),
                    }));
            }),
            create: vi.fn(async (args: any) => {
                const ts = args.data.scheduledFor instanceof Date ? args.data.scheduledFor : new Date();
                const row = {
                    id: `run_${runSeq++}`,
                    sessionId: null,
                    startedAt: null,
                    finishedAt: null,
                    errorCode: null,
                    sealedResult: null,
                    createdAt: ts,
                    updatedAt: ts,
                    ...args.data,
                };
                runs.push(row);
                return row;
            }),
            updateMany: vi.fn(async (args: any) => {
                let count = 0;
                for (const r of runs) {
                    if (args.where.id && r.id !== args.where.id) continue;
                    if (args.where.status && r.status !== args.where.status) continue;
                    Object.assign(r, args.data);
                    count += 1;
                }
                return { count };
            }),
        },
        session: {
            findMany: vi.fn(async (args: any) => {
                const ids: string[] | undefined = args?.where?.id?.in;
                return sessions.filter((s) => !ids || ids.includes(s.id));
            }),
        },
    };

    return {
        tasks,
        runs,
        sessions,
        rpcMethods,
        invokeUserRpcMock,
        hasUserRpcMethodMock,
        emitEphemeralMock,
        dbMock,
        resetState,
    };
});

vi.mock('@/storage/db', () => ({ db: dbMock }));
vi.mock('@/app/api/socket/rpcRegistry', () => ({
    invokeUserRpc: invokeUserRpcMock,
    hasUserRpcMethod: hasUserRpcMethodMock,
}));
vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: { emitEphemeral: emitEphemeralMock },
    buildScheduledTaskUpdatedEphemeral: (taskId: string, action: string) => ({ type: 'scheduled-task-updated', taskId, action }),
    buildScheduledTaskRunUpdatedEphemeral: (taskId: string, runId: string, status: string, sessionId?: string | null) => ({
        type: 'scheduled-task-run-updated',
        taskId,
        runId,
        status,
        sessionId,
    }),
}));

import { runScheduledTaskTick } from './scheduler';

function makeTask(overrides: Record<string, unknown> = {}) {
    return {
        id: 'task_1',
        accountId: 'acc_1',
        machineId: 'machine_1',
        enabled: true,
        scheduleKind: 'daily',
        scheduleSpec: { kind: 'daily', hour: 9, minute: 0 },
        timezone: 'UTC',
        nextRunAt: new Date('2026-12-01T09:00:00.000Z'),
        lastRunAt: null,
        lastRunStatus: null,
        overlapPolicy: 'skip',
        offlinePolicy: 'skip',
        offlineGraceSec: 3600,
        timeoutSec: 1800,
        notifyPolicy: 'on_error',
        sessionMode: 'new',
        reuseSessionId: null,
        sealedPayload: 'e2e1:AAAA',
        payloadVersion: 1,
        ...overrides,
    };
}

describe('scheduledTaskWorker scheduler tick', () => {
    beforeEach(() => {
        resetState();
    });

    it('claims a due recurring task, advances nextRunAt, and dispatches RPC when machine is online', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask());
        rpcMethods.add('machine_1:scheduled-task-dispatch');

        await runScheduledTaskTick(now);

        expect(tasks[0].enabled).toBe(true);
        expect(tasks[0].nextRunAt?.toISOString()).toBe('2026-12-02T09:00:00.000Z');
        expect(runs).toHaveLength(1);
        expect(runs[0].status).toBe('dispatching');
        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'machine_1:scheduled-task-dispatch',
            expect.objectContaining({
                taskId: 'task_1',
                triggerType: 'scheduled',
                sealedPayload: 'e2e1:AAAA',
            }),
            expect.any(Number),
        );
    });

    it('disables a one-time task once claimed', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            scheduleKind: 'once',
            scheduleSpec: { kind: 'once', runAt: '2026-12-01T09:00:00.000Z' },
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');

        await runScheduledTaskTick(now);

        expect(tasks[0].enabled).toBe(false);
        expect(tasks[0].nextRunAt).toBeNull();
        expect(runs[0].status).toBe('dispatching');
    });

    it('skips overlap when overlapPolicy=skip and another run is active', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({ overlapPolicy: 'skip' }));
        runs.push({
            id: 'run_existing',
            taskId: 'task_1',
            accountId: 'acc_1',
            machineId: 'machine_1',
            triggerType: 'scheduled',
            scheduledFor: new Date('2026-11-30T09:00:00.000Z'),
            status: 'running',
            dispatchToken: 'tok_old',
            sessionId: 'sess_1',
            startedAt: new Date('2026-12-01T08:55:00.000Z'),
            finishedAt: null,
            updatedAt: now,
            createdAt: now,
        });
        rpcMethods.add('machine_1:scheduled-task-dispatch');

        await runScheduledTaskTick(now);

        expect(runs).toHaveLength(2);
        expect(runs[1].status).toBe('skipped_overlap');
        expect(invokeUserRpcMock).not.toHaveBeenCalled();
    });

    it('marks offline runs as skipped_offline when offlinePolicy=skip, and keeps queued for catch_up within grace', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(
            makeTask({ id: 'task_skip', offlinePolicy: 'skip' }),
            makeTask({ id: 'task_catch', offlinePolicy: 'catch_up', offlineGraceSec: 3600 }),
        );

        await runScheduledTaskTick(now);

        const skipRun = runs.find((r) => r.taskId === 'task_skip');
        const catchRun = runs.find((r) => r.taskId === 'task_catch');
        expect(skipRun.status).toBe('skipped_offline');
        expect(catchRun.status).toBe('queued');
        expect(invokeUserRpcMock).not.toHaveBeenCalled();

        // Machine comes online 10 minutes later (within 1h grace window)
        rpcMethods.add('machine_1:scheduled-task-dispatch');
        await runScheduledTaskTick(new Date('2026-12-01T09:10:00.000Z'));

        expect(catchRun.status).toBe('dispatching');
        expect(catchRun.triggerType).toBe('catch_up');
        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
    });

    it('cancels timed-out running runs via RPC', async () => {
        const now = new Date('2026-12-01T10:00:00.000Z');
        tasks.push(makeTask({
            nextRunAt: new Date('2026-12-02T09:00:00.000Z'),
            timeoutSec: 600,
        }));
        runs.push({
            id: 'run_timed',
            taskId: 'task_1',
            accountId: 'acc_1',
            machineId: 'machine_1',
            triggerType: 'scheduled',
            scheduledFor: new Date('2026-12-01T09:00:00.000Z'),
            status: 'running',
            dispatchToken: 'tok_timed',
            sessionId: 'sess_timed',
            startedAt: new Date('2026-12-01T09:40:00.000Z'), // 20 min elapsed > 10 min timeout
            finishedAt: null,
            updatedAt: new Date('2026-12-01T09:40:00.000Z'),
            createdAt: new Date('2026-12-01T09:40:00.000Z'),
        });
        rpcMethods.add('machine_1:scheduled-task-cancel');
        rpcMethods.add('sess_timed:scheduled-task-cancel');

        await runScheduledTaskTick(now);

        expect(runs[0].status).toBe('timed_out');
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'machine_1:scheduled-task-cancel',
            { runId: 'run_timed', taskId: 'task_1', dispatchToken: 'tok_timed' },
            expect.any(Number),
        );
        // A follow-up run in a live reuse session is not tracked by the daemon, so the session is told too
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'sess_timed:scheduled-task-cancel',
            { runId: 'run_timed', taskId: 'task_1', dispatchToken: 'tok_timed' },
            expect.any(Number),
        );
    });

    it('keeps at most one queued run per task when overlapPolicy=queue', async () => {
        tasks.push(makeTask({ overlapPolicy: 'queue' }));
        runs.push({
            id: 'run_long',
            taskId: 'task_1',
            accountId: 'acc_1',
            machineId: 'machine_1',
            triggerType: 'scheduled',
            scheduledFor: new Date('2026-12-01T08:55:00.000Z'),
            status: 'running',
            dispatchToken: 'tok_long',
            sessionId: 'sess_long',
            startedAt: new Date('2026-12-01T08:55:00.000Z'),
            finishedAt: null,
            updatedAt: new Date('2026-12-01T08:55:00.000Z'),
            createdAt: new Date('2026-12-01T08:55:00.000Z'),
        });
        rpcMethods.add('machine_1:scheduled-task-dispatch');

        await runScheduledTaskTick(new Date('2026-12-01T09:00:05.000Z'));
        expect(runs.filter((r) => r.status === 'queued')).toHaveLength(1);

        tasks[0].nextRunAt = new Date('2026-12-01T09:05:00.000Z');
        await runScheduledTaskTick(new Date('2026-12-01T09:05:05.000Z'));

        const queued = runs.filter((r) => r.status === 'queued');
        expect(queued).toHaveLength(1);
        expect(queued[0].scheduledFor).toEqual(new Date('2026-12-01T09:05:00.000Z'));
        expect(invokeUserRpcMock).not.toHaveBeenCalled();
    });

    it('keeps a long-running run alive when its session has recent message activity within timeoutSec', async () => {
        const now = new Date('2026-12-01T11:30:00.000Z');
        tasks.push(makeTask({
            nextRunAt: new Date('2026-12-02T09:00:00.000Z'),
            timeoutSec: 3600, // 60 min inactivity timeout
        }));
        runs.push({
            id: 'run_active_long',
            taskId: 'task_1',
            accountId: 'acc_1',
            machineId: 'machine_1',
            triggerType: 'scheduled',
            scheduledFor: new Date('2026-12-01T09:00:00.000Z'),
            status: 'running',
            dispatchToken: 'tok_active',
            sessionId: 'sess_active',
            startedAt: new Date('2026-12-01T09:00:00.000Z'), // 2.5h elapsed total
            finishedAt: null,
            updatedAt: new Date('2026-12-01T09:00:00.000Z'),
            createdAt: new Date('2026-12-01T09:00:00.000Z'),
        });
        sessions.push({
            id: 'sess_active',
            lastMessageAt: new Date('2026-12-01T11:05:00.000Z'), // 25 min ago <= 60 min
        });
        rpcMethods.add('machine_1:scheduled-task-cancel');

        await runScheduledTaskTick(now);

        expect(runs[0].status).toBe('running');
        expect(invokeUserRpcMock).not.toHaveBeenCalled();

        // Once 61 min pass with no new messages, it times out
        await runScheduledTaskTick(new Date('2026-12-01T12:06:00.000Z'));
        expect(runs[0].status).toBe('timed_out');
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'machine_1:scheduled-task-cancel',
            { runId: 'run_active_long', taskId: 'task_1', dispatchToken: 'tok_active' },
            expect.any(Number),
        );
    });

    it('measures inactivity from startedAt rather than older messages on reused sessions', async () => {
        const now = new Date('2026-12-01T09:10:00.000Z');
        tasks.push(makeTask({
            nextRunAt: new Date('2026-12-02T09:00:00.000Z'),
            timeoutSec: 3600,
            sessionMode: 'reuse',
            reuseSessionId: 'sess_reused',
        }));
        runs.push({
            id: 'run_reused',
            taskId: 'task_1',
            accountId: 'acc_1',
            machineId: 'machine_1',
            triggerType: 'scheduled',
            scheduledFor: new Date('2026-12-01T09:00:00.000Z'),
            status: 'running',
            dispatchToken: 'tok_reused',
            sessionId: 'sess_reused',
            startedAt: new Date('2026-12-01T09:00:00.000Z'), // 10 min ago
            finishedAt: null,
            updatedAt: new Date('2026-12-01T09:00:00.000Z'),
            createdAt: new Date('2026-12-01T09:00:00.000Z'),
        });
        sessions.push({
            id: 'sess_reused',
            lastMessageAt: new Date('2026-11-30T09:00:00.000Z'), // yesterday (older than startedAt)
        });

        await runScheduledTaskTick(now);

        expect(runs[0].status).toBe('running');
        expect(invokeUserRpcMock).not.toHaveBeenCalled();
    });

    it('dispatches directly to live reuse session via scheduled-task-followup when online', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            sessionMode: 'reuse',
            reuseSessionId: 'sess_live',
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');
        rpcMethods.add('sess_live:scheduled-task-followup');

        await runScheduledTaskTick(now);

        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'sess_live:scheduled-task-followup',
            expect.objectContaining({
                taskId: 'task_1',
                reuseSessionId: 'sess_live',
            }),
            expect.any(Number),
        );
    });

    it('skips the run without daemon dispatch when the live reuse session is busy', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            sessionMode: 'reuse',
            reuseSessionId: 'sess_busy',
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');
        rpcMethods.add('sess_busy:scheduled-task-followup');
        invokeUserRpcMock.mockResolvedValueOnce({ accepted: false, sessionId: 'sess_busy', reason: 'busy' });

        await runScheduledTaskTick(now);

        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(runs[0]).toMatchObject({ status: 'skipped_overlap', errorCode: 'REUSE_SESSION_BUSY' });
        expect(tasks[0]).toMatchObject({ lastRunStatus: 'skipped_overlap', reuseSessionId: 'sess_busy' });
    });

    it('requeues the run when the live reuse session is busy and overlapPolicy=queue', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            sessionMode: 'reuse',
            reuseSessionId: 'sess_busy',
            overlapPolicy: 'queue',
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');
        rpcMethods.add('sess_busy:scheduled-task-followup');
        invokeUserRpcMock.mockResolvedValueOnce({ accepted: false, sessionId: 'sess_busy', reason: 'busy' });

        await runScheduledTaskTick(now);

        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(runs[0]).toMatchObject({ status: 'queued' });
        expect(runs[0].finishedAt ?? null).toBeNull();
        expect(tasks[0].lastRunStatus ?? null).toBeNull();
    });

    it('fails the run without daemon dispatch when the live reuse session follow-up errors', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            sessionMode: 'reuse',
            reuseSessionId: 'sess_live',
            notifyPolicy: 'never',
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');
        rpcMethods.add('sess_live:scheduled-task-followup');
        invokeUserRpcMock.mockRejectedValueOnce(new Error('RPC timeout'));

        await runScheduledTaskTick(now);

        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(runs[0]).toMatchObject({ status: 'failed', errorCode: 'REUSE_FOLLOWUP_FAILED' });
        expect(tasks[0]).toMatchObject({ lastRunStatus: 'failed' });
    });

    it('dispatches to the machine daemon when the reuse session is offline', async () => {
        const now = new Date('2026-12-01T09:00:05.000Z');
        tasks.push(makeTask({
            sessionMode: 'reuse',
            reuseSessionId: 'sess_gone',
        }));
        rpcMethods.add('machine_1:scheduled-task-dispatch');

        await runScheduledTaskTick(now);

        expect(invokeUserRpcMock).toHaveBeenCalledTimes(1);
        expect(invokeUserRpcMock).toHaveBeenCalledWith(
            'acc_1',
            'machine_1:scheduled-task-dispatch',
            expect.objectContaining({ reuseSessionId: 'sess_gone' }),
            expect.any(Number),
        );
    });
});
