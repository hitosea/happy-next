import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type Fastify } from "../types";
import { db } from "@/storage/db";
import { log } from "@/utils/log";
import { hasUserRpcMethod } from "@/app/api/socket/rpcRegistry";
import {
    classifyInactiveScheduledTask,
    computeNextRunAt,
    isScheduledTaskRunActive,
    isScheduledTaskRunTerminal,
    SCHEDULED_TASK_TERMINAL_RUN_STATUSES,
    isValidTimezone,
    parseCronExpression,
    ScheduleSpecSchema,
    ScheduledTaskInactiveKindSchema,
    ScheduledTaskNotifyPolicySchema,
    ScheduledTaskOfflinePolicySchema,
    ScheduledTaskOverlapPolicySchema,
    ScheduledTaskSessionModeSchema,
    SEALED_ENVELOPE_PATTERN,
} from "happy-wire";
import {
    dispatchScheduledTaskRun,
    sendScheduledTaskCancelRpc,
} from "@/app/scheduledTasks/scheduler";
import { sendScheduledTaskErrorPush } from "@/app/scheduledTasks/notify";
import {
    emitScheduledTaskRunUpdated,
    emitScheduledTaskUpdated,
    parseStoredScheduleSpec,
    SCHEDULED_TASK_RPC_DISPATCH_METHOD,
    SCHEDULED_TASK_RPC_FOLLOWUP_METHOD,
    serializeScheduledTask,
    serializeScheduledTaskRun,
} from "@/app/scheduledTasks/state";

const SEALED_PAYLOAD_MAX_LENGTH = 300_000;
const SEALED_RESULT_MAX_LENGTH = 64_000;
const SEALED_MANUAL_MAX_LENGTH = 4_096;

const sealedPayloadSchema = z.string().max(SEALED_PAYLOAD_MAX_LENGTH).regex(
    SEALED_ENVELOPE_PATTERN,
    'sealedPayload must be encrypted with the account orchestrator key (e2e1:...)',
);

const sealedResultSchema = z.string().max(SEALED_RESULT_MAX_LENGTH).regex(
    SEALED_ENVELOPE_PATTERN,
    'sealedResult must be encrypted with the account orchestrator key (e2e1:...)',
);

const sealedManualSchema = z.string().max(SEALED_MANUAL_MAX_LENGTH).regex(
    SEALED_ENVELOPE_PATTERN,
    'manualTriggerSeal must be encrypted with the account orchestrator key (e2e1:...)',
);

function validateScheduleOrError(spec: z.infer<typeof ScheduleSpecSchema>, timezone: string): string | null {
    if (!isValidTimezone(timezone)) {
        return `Invalid IANA timezone: ${timezone}`;
    }
    if (spec.kind === 'cron') {
        try {
            parseCronExpression(spec.expression);
        } catch (error) {
            return error instanceof Error ? error.message : 'Invalid cron expression';
        }
    }
    return null;
}

type ScheduledTaskDot = 'none' | 'completed' | 'running' | 'warning' | 'error';

const SCHEDULED_TASK_DOT_SEVERITY: Record<ScheduledTaskDot, number> = {
    none: 0,
    completed: 1,
    running: 2,
    warning: 3,
    error: 4,
};

function buildScheduledTaskCursorWhere(cursor: { updatedAt: Date; id: string } | null) {
    if (!cursor) return {};
    return {
        OR: [
            { updatedAt: { lt: cursor.updatedAt } },
            { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
        ],
    };
}

function encodeScheduledTaskCursor(task: { updatedAt: Date; id: string }): string {
    return `${task.updatedAt.toISOString()}|${task.id}`;
}

function parseScheduledTaskCursor(cursor: string): { updatedAt: Date; id: string } | null {
    const sepIndex = cursor.indexOf('|');
    if (sepIndex <= 0 || sepIndex >= cursor.length - 1) return null;
    const iso = cursor.slice(0, sepIndex);
    const id = cursor.slice(sepIndex + 1);
    if (!id) return null;
    const updatedAt = new Date(iso);
    if (Number.isNaN(updatedAt.getTime())) return null;
    return { updatedAt, id };
}

export function scheduledTaskRoutes(app: Fastify) {
    // Lightweight account-level summary for tabs, unread dots, and session badges
    app.get('/v1/scheduled-tasks/summary', {
        preHandler: app.authenticate,
    }, async (request, reply) => {
        const accountId = request.userId;
        const rows = await db.scheduledTask.findMany({
            where: { accountId },
            select: {
                enabled: true,
                scheduleKind: true,
                scheduleSpec: true,
                nextRunAt: true,
                lastRunAt: true,
                lastRunStatus: true,
                lastViewedAt: true,
                reuseSessionId: true,
            },
        });

        const nowMs = Date.now();
        let enabledCount = 0;
        let inactiveCount = 0;
        let inactiveCompletedCount = 0;
        let inactivePausedCount = 0;
        let unreadCount = 0;
        let hasRunning = false;
        let dot: ScheduledTaskDot = 'none';
        let enabledDot: ScheduledTaskDot = 'none';
        let inactiveDot: ScheduledTaskDot = 'none';
        const pendingReuseSessionIdSet = new Set<string>();

        const pickStronger = (current: ScheduledTaskDot, candidate: ScheduledTaskDot): ScheduledTaskDot => (
            SCHEDULED_TASK_DOT_SEVERITY[candidate] > SCHEDULED_TASK_DOT_SEVERITY[current]
                ? candidate
                : current
        );

        const promoteDot = (candidate: ScheduledTaskDot, enabled: boolean) => {
            dot = pickStronger(dot, candidate);
            if (enabled) {
                enabledDot = pickStronger(enabledDot, candidate);
            } else {
                inactiveDot = pickStronger(inactiveDot, candidate);
            }
        };

        for (const row of rows) {
            if (row.enabled) {
                enabledCount += 1;
                if (row.reuseSessionId && row.nextRunAt !== null) {
                    pendingReuseSessionIdSet.add(row.reuseSessionId);
                }
            } else {
                inactiveCount += 1;
                if (classifyInactiveScheduledTask(row, nowMs) === 'completed') {
                    inactiveCompletedCount += 1;
                } else {
                    inactivePausedCount += 1;
                }
            }

            const status = row.lastRunStatus;
            if (!status) continue;

            if (isScheduledTaskRunActive(status)) {
                hasRunning = true;
                promoteDot('running', row.enabled);
                continue;
            }

            if (!row.lastRunAt) continue;
            const lastRunMs = row.lastRunAt.getTime();
            const viewedMs = row.lastViewedAt ? row.lastViewedAt.getTime() : 0;
            if (lastRunMs <= viewedMs) continue;

            if (status === 'failed' || status === 'timed_out') {
                unreadCount += 1;
                promoteDot('error', row.enabled);
            } else if (status === 'skipped_offline' || status === 'skipped_overlap') {
                unreadCount += 1;
                promoteDot('warning', row.enabled);
            } else if (status === 'succeeded') {
                unreadCount += 1;
                promoteDot('completed', row.enabled);
            }
        }

        return reply.send({
            enabledCount,
            inactiveCount,
            inactiveCompletedCount,
            inactivePausedCount,
            unreadCount,
            dot,
            enabledDot,
            inactiveDot,
            hasRunning,
            pendingReuseSessionIds: Array.from(pendingReuseSessionIdSet),
        });
    });

    // List scheduled tasks for the authenticated account (optionally paginated via limit + beforeCursor)
    app.get('/v1/scheduled-tasks', {
        preHandler: app.authenticate,
        schema: {
            querystring: z.object({
                machineId: z.string().min(1).optional(),
                externalSource: z.enum(['dootask', 'github']).optional(),
                externalResourceId: z.string().min(1).optional(),
                reuseSessionId: z.string().min(1).optional(),
                enabled: z.enum(['true', 'false']).optional(),
                inactiveKind: ScheduledTaskInactiveKindSchema.optional(),
                limit: z.coerce.number().int().min(1).max(100).optional(),
                beforeCursor: z.string().min(1).optional(),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const {
            machineId,
            externalSource,
            externalResourceId,
            reuseSessionId,
            enabled,
            inactiveKind,
            limit,
            beforeCursor,
        } = request.query;

        const parsedCursor = beforeCursor ? parseScheduledTaskCursor(beforeCursor) : null;
        if (beforeCursor && !parsedCursor) {
            return reply.code(400).send({ error: 'Invalid beforeCursor' });
        }

        const effectiveEnabled = inactiveKind ? false : (enabled !== undefined ? enabled === 'true' : undefined);
        const baseWhere = {
            accountId,
            ...(machineId ? { machineId } : {}),
            ...(externalSource ? { externalSource } : {}),
            ...(externalResourceId ? { externalResourceId } : {}),
            ...(reuseSessionId ? { reuseSessionId } : {}),
            ...(effectiveEnabled !== undefined ? { enabled: effectiveEnabled } : {}),
            ...(inactiveKind === 'completed' ? { scheduleKind: 'once' } : {}),
        };
        const fetchBatch = (cursor: { updatedAt: Date; id: string } | null, take?: number) =>
            db.scheduledTask.findMany({
                where: {
                    ...baseWhere,
                    ...buildScheduledTaskCursorWhere(cursor),
                },
                orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
                ...(take !== undefined ? { take } : {}),
            });

        let matched: Awaited<ReturnType<typeof db.scheduledTask.findMany>>;
        if (!inactiveKind) {
            matched = await fetchBatch(parsedCursor, limit !== undefined ? limit + 1 : undefined);
        } else if (limit === undefined) {
            const nowMs = Date.now();
            const rows = await fetchBatch(parsedCursor);
            matched = rows.filter((row) => classifyInactiveScheduledTask(row, nowMs) === inactiveKind);
        } else {
            const nowMs = Date.now();
            const targetCount = limit + 1;
            const batchSize = Math.max(targetCount, 50);
            matched = [];
            let scanCursor = parsedCursor;
            while (matched.length < targetCount) {
                const batch = await fetchBatch(scanCursor, batchSize);
                for (const row of batch) {
                    if (classifyInactiveScheduledTask(row, nowMs) === inactiveKind) {
                        matched.push(row);
                        if (matched.length >= targetCount) break;
                    }
                }
                if (batch.length < batchSize) break;
                const tail = batch[batch.length - 1];
                scanCursor = { updatedAt: tail.updatedAt, id: tail.id };
            }
        }

        const hasMore = limit !== undefined && matched.length > limit;
        const page = hasMore ? matched.slice(0, limit) : matched;
        const last = page[page.length - 1];

        return reply.send({
            tasks: page.map(serializeScheduledTask),
            hasMore,
            nextCursor: hasMore && last ? encodeScheduledTaskCursor(last) : null,
        });
    });

    // Create a scheduled task
    app.post('/v1/scheduled-tasks', {
        preHandler: app.authenticate,
        schema: {
            body: z.object({
                id: z.string().min(1).max(64).optional(),
                machineId: z.string().min(1).max(128),
                enabled: z.boolean().default(true),
                scheduleSpec: ScheduleSpecSchema,
                timezone: z.string().min(1).max(64).default('UTC'),
                overlapPolicy: ScheduledTaskOverlapPolicySchema.default('skip'),
                offlinePolicy: ScheduledTaskOfflinePolicySchema.default('skip'),
                offlineGraceSec: z.number().int().min(60).max(86_400).default(3600),
                timeoutSec: z.number().int().min(60).max(86_400).default(3600),
                notifyPolicy: ScheduledTaskNotifyPolicySchema.default('on_error'),
                sessionMode: ScheduledTaskSessionModeSchema.default('new'),
                reuseSessionId: z.string().min(1).max(128).nullable().optional(),
                externalSource: z.enum(['dootask', 'github']).nullable().optional(),
                externalResourceId: z.string().min(1).max(128).nullable().optional(),
                sealedPayload: sealedPayloadSchema,
                payloadVersion: z.number().int().min(1).default(1),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const body = request.body;

        const scheduleError = validateScheduleOrError(body.scheduleSpec, body.timezone);
        if (scheduleError) {
            return reply.code(400).send({ error: scheduleError });
        }

        const machine = await db.machine.findUnique({
            where: { accountId_id: { accountId, id: body.machineId } },
            select: { id: true },
        });
        if (!machine) {
            return reply.code(404).send({ error: 'Target machine not found' });
        }

        const effectiveReuseSessionId = body.sessionMode === 'reuse' ? (body.reuseSessionId ?? null) : null;
        if (effectiveReuseSessionId) {
            const targetSession = await db.session.findFirst({
                where: { id: effectiveReuseSessionId, accountId },
                select: { id: true },
            });
            if (!targetSession) {
                return reply.code(404).send({ error: 'Target session not found' });
            }
        }

        const now = new Date();
        const nextRunAt = body.enabled ? computeNextRunAt(body.scheduleSpec, body.timezone, now) : null;
        if (body.enabled && body.scheduleSpec.kind === 'once' && !nextRunAt) {
            return reply.code(400).send({ error: 'One-time schedule timestamp must be in the future' });
        }

        const created = await db.scheduledTask.create({
            data: {
                ...(body.id ? { id: body.id } : {}),
                accountId,
                machineId: body.machineId,
                enabled: body.enabled && (nextRunAt !== null),
                scheduleKind: body.scheduleSpec.kind,
                scheduleSpec: body.scheduleSpec,
                timezone: body.timezone,
                nextRunAt,
                overlapPolicy: body.overlapPolicy,
                offlinePolicy: body.offlinePolicy,
                offlineGraceSec: body.offlineGraceSec,
                timeoutSec: body.timeoutSec,
                notifyPolicy: body.notifyPolicy,
                sessionMode: body.sessionMode,
                reuseSessionId: effectiveReuseSessionId,
                externalSource: body.externalSource ?? null,
                externalResourceId: body.externalResourceId ?? null,
                sealedPayload: body.sealedPayload,
                payloadVersion: body.payloadVersion,
            },
        });

        emitScheduledTaskUpdated(accountId, created.id, 'created');
        return reply.code(201).send({ task: serializeScheduledTask(created) });
    });

    // Get one scheduled task with recent runs
    app.get('/v1/scheduled-tasks/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
            querystring: z.object({
                runsLimit: z.coerce.number().int().min(1).max(100).default(10),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;
        const { runsLimit } = request.query;

        const task = await db.scheduledTask.findFirst({
            where: { id, accountId },
            include: {
                runs: {
                    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                    take: runsLimit + 1,
                },
                _count: {
                    select: { runs: true },
                },
            },
        });
        if (!task) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        const hasMore = task.runs.length > runsLimit;
        const page = hasMore ? task.runs.slice(0, runsLimit) : task.runs;

        return reply.send({
            task: serializeScheduledTask(task),
            runs: page.map(serializeScheduledTaskRun),
            runsHasMore: hasMore,
            runsNextCursor: hasMore ? page[page.length - 1]?.id ?? null : null,
            runsTotalCount: task._count.runs,
        });
    });

    // Update a scheduled task (config or enabled toggle)
    app.patch('/v1/scheduled-tasks/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
            body: z.object({
                machineId: z.string().min(1).max(128).optional(),
                enabled: z.boolean().optional(),
                scheduleSpec: ScheduleSpecSchema.optional(),
                timezone: z.string().min(1).max(64).optional(),
                overlapPolicy: ScheduledTaskOverlapPolicySchema.optional(),
                offlinePolicy: ScheduledTaskOfflinePolicySchema.optional(),
                offlineGraceSec: z.number().int().min(60).max(86_400).optional(),
                timeoutSec: z.number().int().min(60).max(86_400).optional(),
                notifyPolicy: ScheduledTaskNotifyPolicySchema.optional(),
                sessionMode: ScheduledTaskSessionModeSchema.optional(),
                reuseSessionId: z.string().min(1).max(128).nullable().optional(),
                externalSource: z.enum(['dootask', 'github']).nullable().optional(),
                externalResourceId: z.string().min(1).max(128).nullable().optional(),
                sealedPayload: sealedPayloadSchema.optional(),
                payloadVersion: z.number().int().min(1).optional(),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;
        const body = request.body;

        const existing = await db.scheduledTask.findFirst({
            where: { id, accountId },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        if (body.machineId && body.machineId !== existing.machineId) {
            const machine = await db.machine.findUnique({
                where: { accountId_id: { accountId, id: body.machineId } },
                select: { id: true },
            });
            if (!machine) {
                return reply.code(404).send({ error: 'Target machine not found' });
            }
        }

        const effectiveSpec = body.scheduleSpec ?? parseStoredScheduleSpec(existing.scheduleSpec);
        const effectiveTz = body.timezone ?? existing.timezone;
        const effectiveEnabled = body.enabled ?? existing.enabled;

        const scheduleError = validateScheduleOrError(effectiveSpec, effectiveTz);
        if (scheduleError) {
            return reply.code(400).send({ error: scheduleError });
        }

        const scheduleChanged = body.scheduleSpec !== undefined || body.timezone !== undefined;
        const enabledChanged = body.enabled !== undefined && body.enabled !== existing.enabled;

        let nextRunAt = existing.nextRunAt;
        if (!effectiveEnabled) {
            nextRunAt = null;
        } else if (scheduleChanged || enabledChanged || !existing.nextRunAt) {
            nextRunAt = computeNextRunAt(effectiveSpec, effectiveTz, new Date());
            if (effectiveSpec.kind === 'once' && !nextRunAt) {
                return reply.code(400).send({ error: 'One-time schedule timestamp must be in the future' });
            }
        }

        const effectiveSessionMode = body.sessionMode ?? existing.sessionMode;
        const nextReuseSessionId = effectiveSessionMode !== 'reuse'
            ? null
            : body.reuseSessionId !== undefined
                ? body.reuseSessionId
                : undefined;

        if (nextReuseSessionId && nextReuseSessionId !== existing.reuseSessionId) {
            const targetSession = await db.session.findFirst({
                where: { id: nextReuseSessionId, accountId },
                select: { id: true },
            });
            if (!targetSession) {
                return reply.code(404).send({ error: 'Target session not found' });
            }
        }

        const updated = await db.scheduledTask.update({
            where: { id: existing.id },
            data: {
                ...(body.machineId !== undefined ? { machineId: body.machineId } : {}),
                enabled: effectiveEnabled && nextRunAt !== null,
                scheduleKind: effectiveSpec.kind,
                scheduleSpec: effectiveSpec,
                timezone: effectiveTz,
                nextRunAt,
                ...(body.overlapPolicy !== undefined ? { overlapPolicy: body.overlapPolicy } : {}),
                ...(body.offlinePolicy !== undefined ? { offlinePolicy: body.offlinePolicy } : {}),
                ...(body.offlineGraceSec !== undefined ? { offlineGraceSec: body.offlineGraceSec } : {}),
                ...(body.timeoutSec !== undefined ? { timeoutSec: body.timeoutSec } : {}),
                ...(body.notifyPolicy !== undefined ? { notifyPolicy: body.notifyPolicy } : {}),
                ...(body.sessionMode !== undefined ? { sessionMode: body.sessionMode } : {}),
                ...(nextReuseSessionId !== undefined ? { reuseSessionId: nextReuseSessionId } : {}),
                ...(body.externalSource !== undefined ? { externalSource: body.externalSource } : {}),
                ...(body.externalResourceId !== undefined ? { externalResourceId: body.externalResourceId } : {}),
                ...(body.sealedPayload !== undefined ? { sealedPayload: body.sealedPayload } : {}),
                ...(body.payloadVersion !== undefined ? { payloadVersion: body.payloadVersion } : {}),
            },
        });

        emitScheduledTaskUpdated(accountId, updated.id, 'updated');
        return reply.send({ task: serializeScheduledTask(updated) });
    });

    // Delete a scheduled task
    app.delete('/v1/scheduled-tasks/:id', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;

        const existing = await db.scheduledTask.findFirst({
            where: { id, accountId },
            select: { id: true },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        await db.scheduledTask.delete({ where: { id: existing.id } });
        emitScheduledTaskUpdated(accountId, existing.id, 'deleted');
        return reply.send({ deleted: true });
    });

    // Mark all unread scheduled tasks (or a specific subset) as viewed across devices,
    // advancing monotonic lastViewedAt while preserving updatedAt.
    app.post('/v1/scheduled-tasks/viewed-all', {
        preHandler: app.authenticate,
        schema: {
            body: z.object({
                taskIds: z.array(z.string().min(1)).max(500).optional(),
            }).optional(),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const requestedTaskIds = request.body?.taskIds;

        if (requestedTaskIds && requestedTaskIds.length === 0) {
            return reply.send({ updated: [] });
        }

        const tasks = await db.scheduledTask.findMany({
            where: {
                accountId,
                lastRunAt: { not: null },
                ...(requestedTaskIds ? { id: { in: requestedTaskIds } } : {}),
            },
            select: {
                id: true,
                lastRunAt: true,
                lastRunStatus: true,
                lastViewedAt: true,
                updatedAt: true,
            },
        });

        const activeStatuses = new Set(['running', 'dispatching', 'queued']);
        const nowMs = Date.now();
        const updatedItems: Array<{ taskId: string; lastViewedAt: string }> = [];

        for (const existing of tasks) {
            if (!existing.lastRunAt) continue;
            if (existing.lastRunStatus && activeStatuses.has(existing.lastRunStatus)) continue;

            const lastRunMs = existing.lastRunAt.getTime();
            const existingViewedMs = existing.lastViewedAt ? existing.lastViewedAt.getTime() : 0;
            if (existingViewedMs >= lastRunMs) continue;

            const nextViewedAt = new Date(Math.max(nowMs, lastRunMs));
            const updated = await db.scheduledTask.update({
                where: { id: existing.id },
                data: {
                    lastViewedAt: nextViewedAt,
                    // Preserve updatedAt so viewing a task does not re-sort it to the top of the list.
                    updatedAt: existing.updatedAt,
                },
                select: {
                    id: true,
                    lastViewedAt: true,
                },
            });

            const iso = (updated.lastViewedAt ?? nextViewedAt).toISOString();
            emitScheduledTaskUpdated(accountId, existing.id, 'updated', { lastViewedAt: iso });
            updatedItems.push({ taskId: existing.id, lastViewedAt: iso });
        }

        return reply.send({ updated: updatedItems });
    });

    // Mark a scheduled task as viewed across devices (monotonic server timestamp, preserves updatedAt)
    app.post('/v1/scheduled-tasks/:id/viewed', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;

        const existing = await db.scheduledTask.findFirst({
            where: { id, accountId },
            select: {
                id: true,
                lastRunAt: true,
                lastViewedAt: true,
                updatedAt: true,
            },
        });
        if (!existing) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        const nowMs = Date.now();
        const lastRunMs = existing.lastRunAt ? existing.lastRunAt.getTime() : 0;
        const candidateMs = Math.max(nowMs, lastRunMs);
        const existingViewedMs = existing.lastViewedAt ? existing.lastViewedAt.getTime() : 0;

        if (existing.lastViewedAt && candidateMs <= existingViewedMs) {
            return reply.send({
                taskId: existing.id,
                lastViewedAt: existing.lastViewedAt.toISOString(),
            });
        }

        const nextViewedAt = new Date(candidateMs);
        const updated = await db.scheduledTask.update({
            where: { id: existing.id },
            data: {
                lastViewedAt: nextViewedAt,
                // Preserve updatedAt so viewing a task does not re-sort it to the top of the list.
                updatedAt: existing.updatedAt,
            },
            select: {
                id: true,
                lastViewedAt: true,
            },
        });

        const iso = (updated.lastViewedAt ?? nextViewedAt).toISOString();
        emitScheduledTaskUpdated(accountId, existing.id, 'updated', { lastViewedAt: iso });
        return reply.send({
            taskId: existing.id,
            lastViewedAt: iso,
        });
    });

    // Manually trigger a scheduled task ("Run now")
    app.post('/v1/scheduled-tasks/:id/trigger', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
            body: z.object({
                manualTriggerSeal: sealedManualSchema,
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;
        const { manualTriggerSeal } = request.body;

        const task = await db.scheduledTask.findFirst({
            where: { id, accountId },
        });
        if (!task) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        const dispatchMethod = `${task.machineId}:${SCHEDULED_TASK_RPC_DISPATCH_METHOD}`;
        const followupMethod = task.sessionMode === 'reuse' && task.reuseSessionId
            ? `${task.reuseSessionId}:${SCHEDULED_TASK_RPC_FOLLOWUP_METHOD}`
            : null;
        const canDispatch = hasUserRpcMethod(accountId, dispatchMethod)
            || (followupMethod !== null && hasUserRpcMethod(accountId, followupMethod));
        if (!canDispatch) {
            return reply.code(409).send({ error: 'Target machine is offline or its Happy CLI does not support scheduled tasks yet' });
        }

        const now = new Date();
        const dispatchToken = randomUUID();
        const run = await db.scheduledTaskRun.create({
            data: {
                taskId: task.id,
                accountId,
                machineId: task.machineId,
                triggerType: 'manual',
                scheduledFor: now,
                status: 'dispatching',
                dispatchToken,
            },
        });

        emitScheduledTaskRunUpdated(accountId, task.id, run.id, 'dispatching');

        // Dispatch asynchronously so the HTTP response returns immediately with the new run
        void dispatchScheduledTaskRun({
            accountId,
            machineId: task.machineId,
            taskId: task.id,
            runId: run.id,
            dispatchToken,
            overlapPolicy: task.overlapPolicy,
            payload: {
                runId: run.id,
                taskId: task.id,
                dispatchToken,
                triggerType: 'manual',
                scheduledFor: now.toISOString(),
                sealedPayload: task.sealedPayload,
                manualTriggerSeal,
                reuseSessionId: task.sessionMode === 'reuse' ? task.reuseSessionId : null,
                timeoutSec: task.timeoutSec,
                notifyPolicy: task.notifyPolicy as 'always' | 'on_error' | 'never',
            },
        }).catch((error) => {
            // Not awaited: an unhandled rejection here would exit the whole process. The run stays
            // `dispatching` until the scheduled task worker settles it as `DISPATCH_STALE`.
            log({ module: 'scheduled-tasks', level: 'error', taskId: task.id, runId: run.id }, `Error dispatching manual run: ${error}`);
        });

        return reply.code(202).send({ run: serializeScheduledTaskRun(run) });
    });

    // List run history for one task
    app.get('/v1/scheduled-tasks/:id/runs', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ id: z.string().min(1) }),
            querystring: z.object({
                limit: z.coerce.number().int().min(1).max(100).default(10),
                beforeId: z.string().min(1).optional(),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { id } = request.params;
        const { limit, beforeId } = request.query;

        const task = await db.scheduledTask.findFirst({
            where: { id, accountId },
            select: { id: true },
        });
        if (!task) {
            return reply.code(404).send({ error: 'Scheduled task not found' });
        }

        const runs = await db.scheduledTaskRun.findMany({
            where: { taskId: task.id },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: limit + 1,
            ...(beforeId ? { cursor: { id: beforeId }, skip: 1 } : {}),
        });

        const hasMore = runs.length > limit;
        const page = hasMore ? runs.slice(0, limit) : runs;
        return reply.send({
            runs: page.map(serializeScheduledTaskRun),
            hasMore,
            nextCursor: hasMore ? page[page.length - 1]?.id ?? null : null,
        });
    });

    // Cancel an active run
    app.post('/v1/scheduled-tasks/runs/:runId/cancel', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ runId: z.string().min(1) }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { runId } = request.params;

        const run = await db.scheduledTaskRun.findFirst({
            where: { id: runId, accountId },
        });
        if (!run) {
            return reply.code(404).send({ error: 'Scheduled task run not found' });
        }
        if (isScheduledTaskRunTerminal(run.status)) {
            return reply.send({ run: serializeScheduledTaskRun(run) });
        }

        const now = new Date();
        const updated = await db.scheduledTaskRun.update({
            where: { id: run.id },
            data: {
                status: 'cancelled',
                finishedAt: now,
            },
        });

        await db.scheduledTask.update({
            where: { id: run.taskId },
            data: {
                lastRunAt: now,
                lastRunStatus: 'cancelled',
            },
        });

        emitScheduledTaskRunUpdated(accountId, run.taskId, run.id, 'cancelled', run.sessionId);
        emitScheduledTaskUpdated(accountId, run.taskId, 'updated');

        await sendScheduledTaskCancelRpc(accountId, run.machineId, run.sessionId, {
            runId: run.id,
            taskId: run.taskId,
            dispatchToken: run.dispatchToken,
        });

        return reply.send({ run: serializeScheduledTaskRun(updated) });
    });

    // Daemon / session runner callback to report run start or terminal completion
    app.post('/v1/scheduled-tasks/runs/:runId/report', {
        preHandler: app.authenticate,
        schema: {
            params: z.object({ runId: z.string().min(1) }),
            body: z.object({
                dispatchToken: z.string().min(1),
                status: z.enum([
                    'running',
                    'succeeded',
                    'failed',
                    'timed_out',
                    'skipped_completed',
                    'cancelled',
                ]),
                sessionId: z.string().min(1).max(128).optional(),
                errorCode: z.string().max(64).optional(),
                sealedResult: sealedResultSchema.optional(),
                autoPause: z.boolean().optional(),
            }),
        },
    }, async (request, reply) => {
        const accountId = request.userId;
        const { runId } = request.params;
        const body = request.body;

        const run = await db.scheduledTaskRun.findFirst({
            where: { id: runId, accountId },
            include: { task: true },
        });
        if (!run) {
            return reply.code(404).send({ error: 'Scheduled task run not found' });
        }
        if (run.dispatchToken !== body.dispatchToken) {
            return reply.code(403).send({ error: 'Invalid dispatchToken' });
        }
        // Ignore stale reports after run has already reached a terminal state
        if (isScheduledTaskRunTerminal(run.status)) {
            return reply.send({ run: serializeScheduledTaskRun(run), ignored: true });
        }

        const now = new Date();
        const terminal = isScheduledTaskRunTerminal(body.status);
        // A `running` report is guarded on the status read above, so the daemon's late `running` cannot
        // move a run the session already settled back to running. A terminal report only requires the
        // run not to be settled yet: it must still land when a concurrent `running` moved it meanwhile.
        const transitioned = await db.scheduledTaskRun.updateMany({
            where: {
                id: run.id,
                status: terminal ? { notIn: [...SCHEDULED_TASK_TERMINAL_RUN_STATUSES] } : run.status,
            },
            data: {
                status: body.status,
                ...(body.sessionId ? { sessionId: body.sessionId } : {}),
                ...(body.status === 'running' && !run.startedAt ? { startedAt: now } : {}),
                ...(terminal ? { finishedAt: now } : {}),
                ...(body.errorCode !== undefined ? { errorCode: body.errorCode } : {}),
                ...(body.sealedResult !== undefined ? { sealedResult: body.sealedResult } : {}),
            },
        });
        const updated = await db.scheduledTaskRun.findUniqueOrThrow({ where: { id: run.id } });
        if (transitioned.count === 0) {
            return reply.send({ run: serializeScheduledTaskRun(updated), ignored: true });
        }

        const taskUpdate: Record<string, unknown> = {
            lastRunAt: now,
            lastRunStatus: body.status,
        };
        // A reuse task follows its run into a new session (e.g. the daemon resumed it in a new process).
        // An empty binding (the user reset or unbound it) is only claimed by a run's first reported
        // session, so a run started before the reset cannot rebind the task to the old session.
        const claimsBinding = run.task.reuseSessionId !== null || run.sessionId === null;
        if (body.sessionId && run.task.sessionMode === 'reuse' && run.task.reuseSessionId !== body.sessionId && claimsBinding) {
            taskUpdate.reuseSessionId = body.sessionId;
        }
        if (body.autoPause) {
            taskUpdate.enabled = false;
            taskUpdate.nextRunAt = null;
        }

        await db.scheduledTask.update({
            where: { id: run.taskId },
            data: taskUpdate,
        });

        emitScheduledTaskRunUpdated(accountId, run.taskId, run.id, body.status, updated.sessionId);
        emitScheduledTaskUpdated(accountId, run.taskId, 'updated');

        if (body.status === 'failed' || body.status === 'timed_out') {
            void sendScheduledTaskErrorPush({
                accountId,
                taskId: run.taskId,
                runId: run.id,
                notifyPolicy: run.task.notifyPolicy,
                status: body.status,
                sessionId: updated.sessionId,
            });
        }

        return reply.send({ run: serializeScheduledTaskRun(updated), ignored: false });
    });
}
