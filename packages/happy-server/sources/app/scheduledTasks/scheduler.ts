import { randomUUID } from "node:crypto";
import { db } from "@/storage/db";
import { hasUserRpcMethod, invokeUserRpc } from "@/app/api/socket/rpcRegistry";
import { ensureSessionAwake } from "@/app/session/sessionWakeService";
import { delay } from "@/utils/delay";
import { forever } from "@/utils/forever";
import { log, warn } from "@/utils/log";
import { shutdownSignal } from "@/utils/shutdown";
import {
    computeNextRunAt,
    SCHEDULED_TASK_ACTIVE_RUN_STATUSES,
    SCHEDULED_TASK_TERMINAL_RUN_STATUSES,
    type ScheduledTaskDispatchPayload,
    type ScheduledTaskCancelPayload,
    type ScheduledTaskNotifyPolicy,
} from "happy-wire";
import { sendScheduledTaskErrorPush } from "./notify";
import {
    emitScheduledTaskRunUpdated,
    emitScheduledTaskUpdated,
    parseStoredScheduleSpec,
    SCHEDULED_TASK_RPC_CANCEL_METHOD,
    SCHEDULED_TASK_RPC_DISPATCH_METHOD,
    SCHEDULED_TASK_RPC_FOLLOWUP_METHOD,
} from "./state";

export const SCHEDULED_TASK_SCAN_INTERVAL_MS = 5_000;
export const SCHEDULED_TASK_RPC_TIMEOUT_MS = 15_000;
export const SCHEDULED_TASK_DISPATCH_STALE_MS = 60_000;
export const SCHEDULED_TASK_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
export const SCHEDULED_TASK_RUN_MAX_PER_TASK_DEFAULT = 200;
export const SCHEDULED_TASK_RUN_MIN_KEEP_PER_TASK_DEFAULT = 20;
export const SCHEDULED_TASK_RUN_RETENTION_DAYS_DEFAULT = 90;
const CLAIM_BATCH_LIMIT = 50;
const PRUNE_DELETE_BATCH_LIMIT = 500;
const PRUNE_MAX_DELETES_PER_SWEEP = 5_000;

export type ScheduledTaskRunRetentionOptions = {
    maxPerTask?: number;
    minKeepPerTask?: number;
    retentionDays?: number;
    deleteBatchLimit?: number;
    maxDeletesPerSweep?: number;
};

function parseEnvInt(name: string, fallback: number, min: number): number {
    const raw = process.env[name];
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed) || parsed < min) return fallback;
    return parsed;
}

export function resolveScheduledTaskRunRetentionOptions(
    overrides?: ScheduledTaskRunRetentionOptions,
): Required<ScheduledTaskRunRetentionOptions> {
    const maxPerTask = overrides?.maxPerTask
        ?? parseEnvInt('SCHEDULED_TASK_RUN_MAX_PER_TASK', SCHEDULED_TASK_RUN_MAX_PER_TASK_DEFAULT, 1);
    const rawMinKeep = overrides?.minKeepPerTask
        ?? parseEnvInt('SCHEDULED_TASK_RUN_MIN_KEEP_PER_TASK', SCHEDULED_TASK_RUN_MIN_KEEP_PER_TASK_DEFAULT, 0);
    const minKeepPerTask = Math.min(Math.max(0, rawMinKeep), maxPerTask);
    const retentionDays = overrides?.retentionDays
        ?? parseEnvInt('SCHEDULED_TASK_RUN_RETENTION_DAYS', SCHEDULED_TASK_RUN_RETENTION_DAYS_DEFAULT, 0);
    const deleteBatchLimit = Math.max(1, overrides?.deleteBatchLimit ?? PRUNE_DELETE_BATCH_LIMIT);
    const maxDeletesPerSweep = Math.max(1, overrides?.maxDeletesPerSweep ?? PRUNE_MAX_DELETES_PER_SWEEP);

    return {
        maxPerTask,
        minKeepPerTask,
        retentionDays,
        deleteBatchLimit,
        maxDeletesPerSweep,
    };
}

export type DispatchRunAction = {
    accountId: string;
    machineId: string;
    taskId: string;
    runId: string;
    dispatchToken: string;
    overlapPolicy: string;
    payload: ScheduledTaskDispatchPayload;
};

/**
 * Settles a run the server could not hand to any process: moves it from `dispatching` to the given
 * terminal status, records it as the task's last run and, for errors, sends the notify-policy push.
 * Idempotent through the `dispatching` guard, so a retried or raced dispatch settles the run once.
 */
async function settleUndeliveredRun(
    action: DispatchRunAction,
    status: 'failed' | 'skipped_overlap',
    errorCode: string,
): Promise<void> {
    const now = new Date();
    const updated = await db.scheduledTaskRun.updateMany({
        where: {
            id: action.runId,
            status: 'dispatching',
        },
        data: {
            status,
            finishedAt: now,
            errorCode,
        },
    });
    if (updated.count === 0) {
        return;
    }
    await db.scheduledTask.update({
        where: { id: action.taskId },
        data: {
            lastRunAt: now,
            lastRunStatus: status,
        },
    });
    emitScheduledTaskRunUpdated(action.accountId, action.taskId, action.runId, status);
    emitScheduledTaskUpdated(action.accountId, action.taskId, 'updated');
    if (status === 'failed') {
        void sendScheduledTaskErrorPush({
            accountId: action.accountId,
            taskId: action.taskId,
            runId: action.runId,
            notifyPolicy: action.payload.notifyPolicy,
            status,
        });
    }
}

/**
 * Puts a run the busy reuse session turned down back into `queued`, so the queue loop offers it to the
 * session again on a later tick. Idempotent through the `dispatching` guard.
 */
async function requeueBusyRun(action: DispatchRunAction): Promise<void> {
    const updated = await db.scheduledTaskRun.updateMany({
        where: { id: action.runId, status: 'dispatching' },
        data: { status: 'queued', updatedAt: new Date() },
    });
    if (updated.count > 0) {
        emitScheduledTaskRunUpdated(action.accountId, action.taskId, action.runId, 'queued');
    }
}

/**
 * Dispatches one prepared run.
 *
 * For `sessionMode === 'reuse'` tasks whose bound session is online, the run goes to that session
 * only, through the session-scoped follow-up RPC. A busy session (`accepted: false, reason: 'busy'`)
 * sends a scheduled run of an `overlapPolicy: 'queue'` task back to `queued` to wait its turn, and
 * settles any other run (skip policy, or a manual run whose one-shot trigger seal cannot be replayed)
 * as `skipped_overlap`. Any other failure settles it as `failed`. It never falls back to the
 * daemon while the session is online, since the daemon would resume the same agent conversation in a
 * second process and rebind the task to it, leaving the first process running unbound.
 *
 * Otherwise (new-session tasks, or a reuse session that is offline) the machine daemon gets the run;
 * for reuse it resumes from local session bindings. If that RPC fails, the run settles as `failed`.
 */
export async function dispatchScheduledTaskRun(action: DispatchRunAction): Promise<void> {
    const reuseSessionId = action.payload.reuseSessionId;
    const followupMethod = reuseSessionId ? `${reuseSessionId}:${SCHEDULED_TASK_RPC_FOLLOWUP_METHOD}` : null;
    if (reuseSessionId && followupMethod && !hasUserRpcMethod(action.accountId, followupMethod)) {
        const reuseSession = await db.session.findUnique({
            where: { id: reuseSessionId },
            select: { hibernatedMachineId: true },
        });
        if (reuseSession?.hibernatedMachineId) {
            const wakeResult = await ensureSessionAwake(action.accountId, reuseSessionId);
            if (wakeResult.ok) {
                const deadline = Date.now() + 1_500;
                while (Date.now() < deadline && !hasUserRpcMethod(action.accountId, followupMethod)) {
                    await delay(50);
                }
            }
        }
    }
    if (followupMethod && hasUserRpcMethod(action.accountId, followupMethod)) {
        try {
            const res = await invokeUserRpc(
                action.accountId,
                followupMethod,
                action.payload,
                SCHEDULED_TASK_RPC_TIMEOUT_MS,
            ) as { accepted?: boolean; reason?: string; error?: unknown } | null;
            if (res?.accepted === true) {
                return;
            }
            if (res?.reason === 'busy') {
                const waitForSession = action.overlapPolicy === 'queue' && action.payload.triggerType !== 'manual';
                await (waitForSession ? requeueBusyRun(action) : settleUndeliveredRun(action, 'skipped_overlap', 'REUSE_SESSION_BUSY'));
                return;
            }
            warn(
                { module: 'scheduled-task-worker', taskId: action.taskId, runId: action.runId, reuseSessionId },
                `Live reuse-session follow-up rejected the run (${String(res?.error ?? 'not accepted')})`,
            );
        } catch (error) {
            warn(
                { module: 'scheduled-task-worker', taskId: action.taskId, runId: action.runId, reuseSessionId },
                `Live reuse-session follow-up failed (${error instanceof Error ? error.message : String(error)})`,
            );
        }
        await settleUndeliveredRun(action, 'failed', 'REUSE_FOLLOWUP_FAILED');
        return;
    }

    const method = `${action.machineId}:${SCHEDULED_TASK_RPC_DISPATCH_METHOD}`;
    try {
        await invokeUserRpc(
            action.accountId,
            method,
            action.payload,
            SCHEDULED_TASK_RPC_TIMEOUT_MS,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const cliMissingHandler = !hasUserRpcMethod(action.accountId, method);
        const errorCode = cliMissingHandler ? 'MACHINE_OFFLINE_OR_OLD_CLI' : 'RPC_DISPATCH_FAILED';
        warn(
            { module: 'scheduled-task-worker', taskId: action.taskId, runId: action.runId },
            `Dispatch RPC failed (${errorCode}): ${message}`,
        );
        await settleUndeliveredRun(action, 'failed', errorCode);
    }
}

/**
 * Tells the processes that may be executing a run to stop it: the machine daemon (runs it spawned)
 * and, when the run reported a session, that session (a follow-up run in a live reuse session, which
 * the daemon does not track; it aborts the turn and stays up). Best effort: offline targets are
 * skipped and RPC failures only logged, since the run is already settled on the server.
 */
export async function sendScheduledTaskCancelRpc(
    accountId: string,
    machineId: string,
    sessionId: string | null,
    payload: ScheduledTaskCancelPayload,
): Promise<void> {
    const methods = [
        `${machineId}:${SCHEDULED_TASK_RPC_CANCEL_METHOD}`,
        ...(sessionId ? [`${sessionId}:${SCHEDULED_TASK_RPC_CANCEL_METHOD}`] : []),
    ].filter((method) => hasUserRpcMethod(accountId, method));
    await Promise.all(methods.map(async (method) => {
        try {
            await invokeUserRpc(accountId, method, payload, SCHEDULED_TASK_RPC_TIMEOUT_MS);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            warn(
                { module: 'scheduled-task-worker', taskId: payload.taskId, runId: payload.runId },
                `Cancel RPC ${method} failed: ${message}`,
            );
        }
    }));
}

/**
 * Step 1: Claim due enabled tasks using optimistic locking on `(id, nextRunAt)` so
 * multiple server replicas never double-fire the same schedule slot.
 */
async function claimDueTasks(now: Date): Promise<void> {
    const dueTasks = await db.scheduledTask.findMany({
        where: {
            enabled: true,
            nextRunAt: { lte: now },
        },
        orderBy: { nextRunAt: 'asc' },
        take: CLAIM_BATCH_LIMIT,
    });

    for (const task of dueTasks) {
        if (!task.nextRunAt) continue;
        const scheduledFor = task.nextRunAt;

        let nextRunAt: Date | null = null;
        let nextEnabled = task.enabled;
        try {
            const spec = parseStoredScheduleSpec(task.scheduleSpec);
            if (spec.kind === 'once') {
                nextRunAt = null;
                nextEnabled = false;
            } else {
                // Advance strictly past `now` so a long server outage does not storm missed runs
                nextRunAt = computeNextRunAt(spec, task.timezone, now);
                if (!nextRunAt) {
                    nextEnabled = false;
                }
            }
        } catch (error) {
            warn(
                { module: 'scheduled-task-worker', taskId: task.id },
                `Invalid schedule spec; disabling task: ${error instanceof Error ? error.message : String(error)}`,
            );
            await db.scheduledTask.updateMany({
                where: { id: task.id, nextRunAt: scheduledFor },
                data: { enabled: false, nextRunAt: null },
            });
            continue;
        }

        // Optimistic lock: only one worker replica wins this slot
        const claimed = await db.scheduledTask.updateMany({
            where: {
                id: task.id,
                enabled: true,
                nextRunAt: scheduledFor,
            },
            data: {
                enabled: nextEnabled,
                nextRunAt,
            },
        });
        if (claimed.count === 0) {
            continue;
        }

        const activeRun = await db.scheduledTaskRun.findFirst({
            where: {
                taskId: task.id,
                status: { in: [...SCHEDULED_TASK_ACTIVE_RUN_STATUSES] },
            },
            select: { id: true },
        });

        const dispatchToken = randomUUID();
        if (activeRun && task.overlapPolicy === 'skip') {
            const skipped = await db.scheduledTaskRun.create({
                data: {
                    taskId: task.id,
                    accountId: task.accountId,
                    machineId: task.machineId,
                    triggerType: 'scheduled',
                    scheduledFor,
                    status: 'skipped_overlap',
                    dispatchToken,
                    finishedAt: now,
                },
            });
            await db.scheduledTask.update({
                where: { id: task.id },
                data: {
                    lastRunAt: now,
                    lastRunStatus: 'skipped_overlap',
                },
            });
            emitScheduledTaskRunUpdated(task.accountId, task.id, skipped.id, 'skipped_overlap');
            emitScheduledTaskUpdated(task.accountId, task.id, 'updated');
            continue;
        }

        // A task keeps at most one waiting run: a slot that fires while one is still queued (behind a
        // long run, a busy reuse session or an offline machine) moves it to the newest slot instead
        // of stacking another, so the task runs once when it can rather than replaying a backlog.
        const waitingRun = activeRun
            ? await db.scheduledTaskRun.findFirst({
                where: { taskId: task.id, status: 'queued' },
                select: { id: true },
            })
            : null;
        if (waitingRun) {
            const merged = await db.scheduledTaskRun.updateMany({
                where: { id: waitingRun.id, status: 'queued' },
                data: { scheduledFor, updatedAt: now },
            });
            if (merged.count > 0) {
                emitScheduledTaskRunUpdated(task.accountId, task.id, waitingRun.id, 'queued');
                continue;
            }
        }

        // Enqueue the run; `processQueuedRuns` handles machine online/offline & dispatch.
        const queued = await db.scheduledTaskRun.create({
            data: {
                taskId: task.id,
                accountId: task.accountId,
                machineId: task.machineId,
                triggerType: 'scheduled',
                scheduledFor,
                status: 'queued',
                dispatchToken,
            },
        });
        emitScheduledTaskRunUpdated(task.accountId, task.id, queued.id, 'queued');
        emitScheduledTaskUpdated(task.accountId, task.id, 'updated');
    }
}

/**
 * Step 2: Inspect queued runs. Skip if machine is offline past policy/grace window;
 * otherwise transition to `dispatching` and invoke RPC when no other run of the same task is active.
 */
async function processQueuedRuns(now: Date): Promise<DispatchRunAction[]> {
    const queuedRuns = await db.scheduledTaskRun.findMany({
        where: { status: 'queued' },
        include: { task: true },
        orderBy: { createdAt: 'asc' },
        take: CLAIM_BATCH_LIMIT,
    });

    const actions: DispatchRunAction[] = [];
    const busyTaskIds = new Set<string>();

    for (const run of queuedRuns) {
        const task = run.task;
        if (busyTaskIds.has(task.id)) continue;

        // Ensure no other run of this task is currently dispatching/running
        const runningSibling = await db.scheduledTaskRun.findFirst({
            where: {
                taskId: task.id,
                id: { not: run.id },
                status: { in: ['dispatching', 'running'] },
            },
            select: { id: true },
        });
        if (runningSibling) {
            busyTaskIds.add(task.id);
            continue;
        }

        const dispatchMethod = `${run.machineId}:${SCHEDULED_TASK_RPC_DISPATCH_METHOD}`;
        const followupMethod = task.sessionMode === 'reuse' && task.reuseSessionId
            ? `${task.reuseSessionId}:${SCHEDULED_TASK_RPC_FOLLOWUP_METHOD}`
            : null;
        const machineOnline = hasUserRpcMethod(run.accountId, dispatchMethod)
            || (followupMethod !== null && hasUserRpcMethod(run.accountId, followupMethod));

        if (!machineOnline) {
            const ageMs = now.getTime() - run.scheduledFor.getTime();
            const graceMs = task.offlineGraceSec * 1000;
            const shouldSkip =
                run.triggerType === 'manual'
                || task.offlinePolicy === 'skip'
                || ageMs > graceMs;

            if (shouldSkip) {
                const updated = await db.scheduledTaskRun.updateMany({
                    where: { id: run.id, status: 'queued' },
                    data: {
                        status: 'skipped_offline',
                        finishedAt: now,
                        errorCode: 'MACHINE_OFFLINE',
                    },
                });
                if (updated.count > 0) {
                    await db.scheduledTask.update({
                        where: { id: task.id },
                        data: {
                            lastRunAt: now,
                            lastRunStatus: 'skipped_offline',
                        },
                    });
                    emitScheduledTaskRunUpdated(run.accountId, task.id, run.id, 'skipped_offline');
                    emitScheduledTaskUpdated(run.accountId, task.id, 'updated');
                    void sendScheduledTaskErrorPush({
                        accountId: run.accountId,
                        taskId: task.id,
                        runId: run.id,
                        notifyPolicy: task.notifyPolicy,
                        status: 'skipped_offline',
                    });
                }
            }
            continue;
        }

        const isCatchUp = run.triggerType === 'scheduled' && now.getTime() - run.scheduledFor.getTime() > 60_000;
        const nextTriggerType = isCatchUp ? 'catch_up' : run.triggerType;

        const transitioned = await db.scheduledTaskRun.updateMany({
            where: { id: run.id, status: 'queued' },
            data: {
                status: 'dispatching',
                triggerType: nextTriggerType,
                updatedAt: now,
            },
        });
        if (transitioned.count === 0) continue;

        busyTaskIds.add(task.id);
        emitScheduledTaskRunUpdated(run.accountId, task.id, run.id, 'dispatching');

        actions.push({
            accountId: run.accountId,
            machineId: run.machineId,
            taskId: task.id,
            runId: run.id,
            dispatchToken: run.dispatchToken,
            overlapPolicy: task.overlapPolicy,
            payload: {
                runId: run.id,
                taskId: task.id,
                dispatchToken: run.dispatchToken,
                triggerType: nextTriggerType as 'scheduled' | 'manual' | 'catch_up',
                scheduledFor: run.scheduledFor.toISOString(),
                sealedPayload: task.sealedPayload,
                reuseSessionId: task.sessionMode === 'reuse' ? task.reuseSessionId : null,
                timeoutSec: task.timeoutSec,
                notifyPolicy: task.notifyPolicy as ScheduledTaskNotifyPolicy,
            },
        });
    }

    return actions;
}

/**
 * Step 3: Fail stale `dispatching` runs (> 60s without daemon ack) and time out
 * `running` runs whose session has had no new messages for `task.timeoutSec`.
 */
async function sweepStaleAndTimedOutRuns(now: Date): Promise<void> {
    const staleCutoff = new Date(now.getTime() - SCHEDULED_TASK_DISPATCH_STALE_MS);
    const staleDispatches = await db.scheduledTaskRun.findMany({
        where: {
            status: 'dispatching',
            updatedAt: { lte: staleCutoff },
        },
        select: {
            id: true,
            taskId: true,
            accountId: true,
            task: { select: { notifyPolicy: true } },
        },
        take: CLAIM_BATCH_LIMIT,
    });

    for (const run of staleDispatches) {
        const res = await db.scheduledTaskRun.updateMany({
            where: { id: run.id, status: 'dispatching' },
            data: {
                status: 'failed',
                finishedAt: now,
                errorCode: 'DISPATCH_STALE',
            },
        });
        if (res.count > 0) {
            await db.scheduledTask.update({
                where: { id: run.taskId },
                data: { lastRunAt: now, lastRunStatus: 'failed' },
            });
            emitScheduledTaskRunUpdated(run.accountId, run.taskId, run.id, 'failed');
            emitScheduledTaskUpdated(run.accountId, run.taskId, 'updated');
            void sendScheduledTaskErrorPush({
                accountId: run.accountId,
                taskId: run.taskId,
                runId: run.id,
                notifyPolicy: run.task?.notifyPolicy,
                status: 'failed',
            });
        }
    }

    const activeRunning = await db.scheduledTaskRun.findMany({
        where: {
            status: 'running',
            startedAt: { not: null },
        },
        include: {
            task: { select: { timeoutSec: true, notifyPolicy: true } },
        },
        take: CLAIM_BATCH_LIMIT,
    });

    const sessionIds = Array.from(new Set(
        activeRunning
            .map((run) => run.sessionId)
            .filter((sid): sid is string => typeof sid === 'string' && sid.length > 0),
    ));
    const lastMessageAtBySessionId = new Map<string, Date>();
    if (sessionIds.length > 0) {
        const sessions = await db.session.findMany({
            where: { id: { in: sessionIds } },
            select: { id: true, lastMessageAt: true },
        });
        for (const s of sessions) {
            if (s.lastMessageAt) {
                lastMessageAtBySessionId.set(s.id, s.lastMessageAt);
            }
        }
    }

    for (const run of activeRunning) {
        if (!run.startedAt) continue;
        const sessionLastMsgAt = run.sessionId ? lastMessageAtBySessionId.get(run.sessionId) : undefined;
        // Measure continuous inactivity since the later of run start and newest session message
        // so long-running active tasks stay alive while stuck runs time out after timeoutSec.
        const lastActivityMs = Math.max(
            run.startedAt.getTime(),
            sessionLastMsgAt ? sessionLastMsgAt.getTime() : 0,
        );
        const idleMs = now.getTime() - lastActivityMs;
        if (idleMs <= run.task.timeoutSec * 1000) continue;

        const res = await db.scheduledTaskRun.updateMany({
            where: { id: run.id, status: 'running' },
            data: {
                status: 'timed_out',
                finishedAt: now,
                errorCode: 'TIMEOUT',
            },
        });
        if (res.count > 0) {
            await db.scheduledTask.update({
                where: { id: run.taskId },
                data: { lastRunAt: now, lastRunStatus: 'timed_out' },
            });
            emitScheduledTaskRunUpdated(run.accountId, run.taskId, run.id, 'timed_out', run.sessionId);
            emitScheduledTaskUpdated(run.accountId, run.taskId, 'updated');
            void sendScheduledTaskErrorPush({
                accountId: run.accountId,
                taskId: run.taskId,
                runId: run.id,
                notifyPolicy: run.task?.notifyPolicy,
                status: 'timed_out',
                sessionId: run.sessionId,
            });
            await sendScheduledTaskCancelRpc(run.accountId, run.machineId, run.sessionId, {
                runId: run.id,
                taskId: run.taskId,
                dispatchToken: run.dispatchToken,
            });
        }
    }
}

/**
 * Prunes old terminal runs per task so `ScheduledTaskRun` does not grow unboundedly:
 *  1. Caps each task to at most `maxPerTask` newest terminal runs (default 200).
 *  2. Removes terminal runs older than `retentionDays` (default 90), while still
 *     preserving at least the newest `minKeepPerTask` terminal runs (default 20).
 * Active (`queued` / `dispatching` / `running`) runs are never touched.
 */
export async function pruneOldScheduledTaskRuns(
    now: Date = new Date(),
    overrides?: ScheduledTaskRunRetentionOptions,
): Promise<number> {
    const {
        maxPerTask,
        minKeepPerTask,
        retentionDays,
        deleteBatchLimit,
        maxDeletesPerSweep,
    } = resolveScheduledTaskRunRetentionOptions(overrides);

    const terminalStatuses = [...SCHEDULED_TASK_TERMINAL_RUN_STATUSES];
    const retentionCutoff = retentionDays > 0
        ? new Date(now.getTime() - retentionDays * 86_400_000)
        : null;

    const tasks = await db.scheduledTask.findMany({
        select: { id: true },
    });

    let totalDeleted = 0;

    for (const task of tasks) {
        if (totalDeleted >= maxDeletesPerSweep) break;

        // 1. Delete terminal runs beyond `maxPerTask`
        while (totalDeleted < maxDeletesPerSweep) {
            const take = Math.min(deleteBatchLimit, maxDeletesPerSweep - totalDeleted);
            const overflowRows = await db.scheduledTaskRun.findMany({
                where: {
                    taskId: task.id,
                    status: { in: terminalStatuses },
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: maxPerTask,
                take,
                select: { id: true },
            });
            if (overflowRows.length === 0) break;

            const deleted = await db.scheduledTaskRun.deleteMany({
                where: {
                    id: { in: overflowRows.map((row) => row.id) },
                    status: { in: terminalStatuses },
                },
            });
            totalDeleted += deleted.count;
            if (deleted.count === 0 || overflowRows.length < take) break;
        }

        if (!retentionCutoff || totalDeleted >= maxDeletesPerSweep) continue;

        // 2. Delete terminal runs older than `retentionDays`, protecting the newest `minKeepPerTask`
        let ageWhere: Record<string, unknown>;
        if (minKeepPerTask > 0) {
            const protectedTail = await db.scheduledTaskRun.findMany({
                where: {
                    taskId: task.id,
                    status: { in: terminalStatuses },
                },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                skip: minKeepPerTask - 1,
                take: 1,
                select: { id: true, createdAt: true },
            });
            if (protectedTail.length === 0) continue;

            const tail = protectedTail[0];
            if (retentionCutoff.getTime() <= tail.createdAt.getTime()) {
                ageWhere = {
                    taskId: task.id,
                    status: { in: terminalStatuses },
                    createdAt: { lt: retentionCutoff },
                };
            } else {
                ageWhere = {
                    taskId: task.id,
                    status: { in: terminalStatuses },
                    OR: [
                        { createdAt: { lt: tail.createdAt } },
                        { createdAt: tail.createdAt, id: { lt: tail.id } },
                    ],
                };
            }
        } else {
            ageWhere = {
                taskId: task.id,
                status: { in: terminalStatuses },
                createdAt: { lt: retentionCutoff },
            };
        }

        while (totalDeleted < maxDeletesPerSweep) {
            const take = Math.min(deleteBatchLimit, maxDeletesPerSweep - totalDeleted);
            const expiredRows = await db.scheduledTaskRun.findMany({
                where: ageWhere,
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                take,
                select: { id: true },
            });
            if (expiredRows.length === 0) break;

            const deleted = await db.scheduledTaskRun.deleteMany({
                where: {
                    id: { in: expiredRows.map((row) => row.id) },
                    status: { in: terminalStatuses },
                },
            });
            totalDeleted += deleted.count;
            if (deleted.count === 0 || expiredRows.length < take) break;
        }
    }

    return totalDeleted;
}

export async function runScheduledTaskTick(now: Date = new Date()): Promise<void> {
    await claimDueTasks(now);
    const dispatchActions = await processQueuedRuns(now);
    for (const action of dispatchActions) {
        await dispatchScheduledTaskRun(action);
    }
    await sweepStaleAndTimedOutRuns(now);
}

export function startScheduledTaskWorker(): void {
    let lastPruneAtMs = 0;
    forever("scheduled-task-worker", async () => {
        const now = new Date();
        try {
            await runScheduledTaskTick(now);
        } catch (error) {
            warn(
                { module: "scheduled-task-worker" },
                `Tick failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
        if (now.getTime() - lastPruneAtMs >= SCHEDULED_TASK_PRUNE_INTERVAL_MS) {
            lastPruneAtMs = now.getTime();
            try {
                const pruned = await pruneOldScheduledTaskRuns(now);
                if (pruned > 0) {
                    log(
                        { module: "scheduled-task-worker", pruned },
                        `Pruned ${pruned} old scheduled task runs`,
                    );
                }
            } catch (error) {
                warn(
                    { module: "scheduled-task-worker" },
                    `Prune failed: ${error instanceof Error ? error.message : String(error)}`,
                );
            }
        }
        await delay(SCHEDULED_TASK_SCAN_INTERVAL_MS, shutdownSignal);
    });
}
