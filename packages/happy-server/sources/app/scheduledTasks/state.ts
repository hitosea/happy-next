import {
    buildScheduledTaskRunUpdatedEphemeral,
    buildScheduledTaskUpdatedEphemeral,
    eventRouter,
} from "@/app/events/eventRouter";
import { ScheduleSpecSchema, type ScheduleSpec } from "happy-wire";

export const SCHEDULED_TASK_RPC_DISPATCH_METHOD = 'scheduled-task-dispatch';
export const SCHEDULED_TASK_RPC_CANCEL_METHOD = 'scheduled-task-cancel';
export const SCHEDULED_TASK_RPC_FOLLOWUP_METHOD = 'scheduled-task-followup';

export type ScheduledTaskRowLike = {
    id: string;
    machineId: string;
    enabled: boolean;
    scheduleKind: string;
    scheduleSpec: unknown;
    timezone: string;
    nextRunAt: Date | null;
    lastRunAt: Date | null;
    lastRunStatus: string | null;
    lastViewedAt?: Date | null;
    overlapPolicy: string;
    offlinePolicy: string;
    offlineGraceSec: number;
    timeoutSec: number;
    notifyPolicy: string;
    sessionMode: string;
    reuseSessionId: string | null;
    externalSource: string | null;
    externalResourceId: string | null;
    sealedPayload: string;
    payloadVersion: number;
    createdAt: Date;
    updatedAt: Date;
};

export type ScheduledTaskRunRowLike = {
    id: string;
    taskId: string;
    machineId: string;
    triggerType: string;
    scheduledFor: Date;
    status: string;
    sessionId: string | null;
    startedAt: Date | null;
    finishedAt: Date | null;
    errorCode: string | null;
    sealedResult: string | null;
    createdAt: Date;
    updatedAt: Date;
};

export function parseStoredScheduleSpec(raw: unknown): ScheduleSpec {
    return ScheduleSpecSchema.parse(raw);
}

export function serializeScheduledTask(task: ScheduledTaskRowLike) {
    return {
        id: task.id,
        machineId: task.machineId,
        enabled: task.enabled,
        scheduleKind: task.scheduleKind,
        scheduleSpec: task.scheduleSpec,
        timezone: task.timezone,
        nextRunAt: task.nextRunAt ? task.nextRunAt.toISOString() : null,
        lastRunAt: task.lastRunAt ? task.lastRunAt.toISOString() : null,
        lastRunStatus: task.lastRunStatus,
        lastViewedAt: task.lastViewedAt ? task.lastViewedAt.toISOString() : null,
        overlapPolicy: task.overlapPolicy,
        offlinePolicy: task.offlinePolicy,
        offlineGraceSec: task.offlineGraceSec,
        timeoutSec: task.timeoutSec,
        notifyPolicy: task.notifyPolicy,
        sessionMode: task.sessionMode,
        reuseSessionId: task.reuseSessionId,
        externalSource: task.externalSource,
        externalResourceId: task.externalResourceId,
        sealedPayload: task.sealedPayload,
        payloadVersion: task.payloadVersion,
        createdAt: task.createdAt.toISOString(),
        updatedAt: task.updatedAt.toISOString(),
    };
}

export function serializeScheduledTaskRun(run: ScheduledTaskRunRowLike) {
    return {
        id: run.id,
        taskId: run.taskId,
        machineId: run.machineId,
        triggerType: run.triggerType,
        scheduledFor: run.scheduledFor.toISOString(),
        status: run.status,
        sessionId: run.sessionId,
        startedAt: run.startedAt ? run.startedAt.toISOString() : null,
        finishedAt: run.finishedAt ? run.finishedAt.toISOString() : null,
        errorCode: run.errorCode,
        sealedResult: run.sealedResult,
        createdAt: run.createdAt.toISOString(),
        updatedAt: run.updatedAt.toISOString(),
    };
}

export function emitScheduledTaskUpdated(
    accountId: string,
    taskId: string,
    action: 'created' | 'updated' | 'deleted',
    extra?: { lastViewedAt?: string },
): void {
    eventRouter.emitEphemeral({
        userId: accountId,
        payload: buildScheduledTaskUpdatedEphemeral(taskId, action, extra),
        recipientFilter: { type: 'user-scoped-only' },
    });
}

export function emitScheduledTaskRunUpdated(
    accountId: string,
    taskId: string,
    runId: string,
    status: string,
    sessionId?: string | null,
): void {
    eventRouter.emitEphemeral({
        userId: accountId,
        payload: buildScheduledTaskRunUpdatedEphemeral(taskId, runId, status, sessionId),
        recipientFilter: { type: 'user-scoped-only' },
    });
}
