import { z } from 'zod';
import {
    parseCronExpression,
    ScheduledTaskAgentSchema,
    ScheduledTaskOfflinePolicySchema,
    ScheduledTaskOverlapPolicySchema,
    ScheduledTaskQoderBuildSchema,
    ScheduledTaskSessionModeSchema,
    ScheduleSpecSchema,
    type ScheduleSpec,
} from 'happy-wire';

export const SCHEDULED_TASK_CREATE_INPUT_SCHEMA = {
    title: z.string().min(1).max(160),
    prompt: z.string().min(1).max(32_000),
    scheduleKind: z.enum(['daily', 'weekly', 'monthly', 'interval', 'cron', 'once']),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    weekdaysOnly: z.boolean().optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    everyMinutes: z.number().int().min(5).max(43_200).optional(),
    cronExpression: z.string().min(9).max(128).optional(),
    runAt: z.string().optional(),
    timezone: z.string().min(1).max(64).optional(),
    machineId: z.string().min(1).max(128).optional(),
    directory: z.string().min(1).max(4096).optional(),
    agent: z.union([ScheduledTaskAgentSchema, z.literal('qodercn')]).optional(),
    qoderBuild: ScheduledTaskQoderBuildSchema.optional(),
    modelMode: z.string().max(128).optional(),
    permissionMode: z.string().max(64).optional(),
    sessionMode: ScheduledTaskSessionModeSchema.optional(),
    reuseCurrentSession: z.boolean().optional(),
    useWorktree: z.boolean().optional(),
    offlinePolicy: ScheduledTaskOfflinePolicySchema.optional(),
    overlapPolicy: ScheduledTaskOverlapPolicySchema.optional(),
    timeoutSec: z.number().int().min(60).max(86_400).optional(),
    enabled: z.boolean().optional(),
};

export const SCHEDULED_TASK_LIST_INPUT_SCHEMA = {
    machineId: z.string().min(1).max(128).optional(),
    includeDisabled: z.boolean().optional(),
    unreadOnly: z.boolean().optional(),
};

export const SCHEDULED_TASK_UPDATE_INPUT_SCHEMA = {
    taskId: z.string().min(1).max(128),
    enabled: z.boolean().optional(),
    title: z.string().min(1).max(160).optional(),
    prompt: z.string().min(1).max(32_000).optional(),
    scheduleKind: z.enum(['daily', 'weekly', 'monthly', 'interval', 'cron', 'once']).optional(),
    hour: z.number().int().min(0).max(23).optional(),
    minute: z.number().int().min(0).max(59).optional(),
    weekdaysOnly: z.boolean().optional(),
    daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
    dayOfMonth: z.number().int().min(1).max(31).optional(),
    everyMinutes: z.number().int().min(5).max(43_200).optional(),
    cronExpression: z.string().min(9).max(128).optional(),
    runAt: z.string().optional(),
    timezone: z.string().min(1).max(64).optional(),
    modelMode: z.string().max(128).optional(),
    permissionMode: z.string().max(64).optional(),
    sessionMode: ScheduledTaskSessionModeSchema.optional(),
    useWorktree: z.boolean().optional(),
    offlinePolicy: ScheduledTaskOfflinePolicySchema.optional(),
    overlapPolicy: ScheduledTaskOverlapPolicySchema.optional(),
    timeoutSec: z.number().int().min(60).max(86_400).optional(),
};

export const SCHEDULED_TASK_DELETE_INPUT_SCHEMA = {
    taskId: z.string().min(1).max(128),
};

export const SCHEDULED_TASK_MARK_READ_INPUT_SCHEMA = {
    taskId: z.string().min(1).max(128).optional(),
    taskIds: z.array(z.string().min(1).max(128)).min(1).max(500).optional(),
    all: z.boolean().optional(),
};

export const SCHEDULED_TASK_RUNS_INPUT_SCHEMA = {
    taskId: z.string().min(1).max(128),
    limit: z.number().int().min(1).max(100).optional(),
    beforeId: z.string().min(1).max(128).optional(),
};

export const SCHEDULED_TASK_TRIGGER_INPUT_SCHEMA = {
    taskId: z.string().min(1).max(128),
};

export const SCHEDULED_TASK_CANCEL_RUN_INPUT_SCHEMA = {
    runId: z.string().min(1).max(128),
};

export interface ScheduleInputFields {
    scheduleKind: 'daily' | 'weekly' | 'monthly' | 'interval' | 'cron' | 'once';
    hour?: number;
    minute?: number;
    weekdaysOnly?: boolean;
    daysOfWeek?: number[];
    dayOfMonth?: number;
    everyMinutes?: number;
    cronExpression?: string;
    runAt?: string;
}

/**
 * Converts flat CLI schedule arguments into a validated `ScheduleSpec`.
 */
export function buildScheduleSpecFromArgs(args: ScheduleInputFields): ScheduleSpec {
    switch (args.scheduleKind) {
        case 'daily': {
            if (args.hour === undefined) {
                throw new Error('`hour` (0-23) is required when scheduleKind is "daily"');
            }
            return ScheduleSpecSchema.parse({
                kind: 'daily',
                hour: args.hour,
                minute: args.minute ?? 0,
                ...(args.weekdaysOnly !== undefined ? { weekdaysOnly: args.weekdaysOnly } : {}),
            });
        }
        case 'weekly': {
            if (!args.daysOfWeek || args.daysOfWeek.length === 0) {
                throw new Error('`daysOfWeek` (array of 0..6) is required when scheduleKind is "weekly"');
            }
            if (args.hour === undefined) {
                throw new Error('`hour` (0-23) is required when scheduleKind is "weekly"');
            }
            return ScheduleSpecSchema.parse({
                kind: 'weekly',
                daysOfWeek: args.daysOfWeek,
                hour: args.hour,
                minute: args.minute ?? 0,
            });
        }
        case 'monthly': {
            if (args.dayOfMonth === undefined) {
                throw new Error('`dayOfMonth` (1-31) is required when scheduleKind is "monthly"');
            }
            if (args.hour === undefined) {
                throw new Error('`hour` (0-23) is required when scheduleKind is "monthly"');
            }
            return ScheduleSpecSchema.parse({
                kind: 'monthly',
                dayOfMonth: args.dayOfMonth,
                hour: args.hour,
                minute: args.minute ?? 0,
            });
        }
        case 'interval': {
            if (args.everyMinutes === undefined) {
                throw new Error('`everyMinutes` (5..43200) is required when scheduleKind is "interval"');
            }
            return ScheduleSpecSchema.parse({
                kind: 'interval',
                everyMinutes: args.everyMinutes,
            });
        }
        case 'cron': {
            if (!args.cronExpression) {
                throw new Error('`cronExpression` (5-field cron) is required when scheduleKind is "cron"');
            }
            parseCronExpression(args.cronExpression);
            return ScheduleSpecSchema.parse({
                kind: 'cron',
                expression: args.cronExpression.trim(),
            });
        }
        case 'once': {
            if (!args.runAt) {
                throw new Error('`runAt` (ISO-8601 timestamp) is required when scheduleKind is "once"');
            }
            const parsedDate = new Date(args.runAt);
            if (Number.isNaN(parsedDate.getTime())) {
                throw new Error(`Invalid ISO-8601 timestamp for runAt: ${args.runAt}`);
            }
            return ScheduleSpecSchema.parse({
                kind: 'once',
                runAt: parsedDate.toISOString(),
            });
        }
    }
}
