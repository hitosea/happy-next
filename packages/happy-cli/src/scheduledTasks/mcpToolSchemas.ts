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

export const SCHEDULED_TASK_TOOL_NAMES = [
    'scheduled_task_create',
    'scheduled_task_list',
    'scheduled_task_update',
    'scheduled_task_delete',
] as const;

export const SCHEDULED_TASK_CREATE_TOOL_SCHEMA = {
    title: 'Create Scheduled Task',
    description:
        'Create a Happy Next scheduled task that runs an AI agent automatically on a schedule (daily, weekly, monthly, interval, cron, or one-time). Defaults to the current machine, working directory, and agent when omitted. Encrypted end-to-end with the user account key.',
    inputSchema: {
        title: z.string().min(1).max(160).describe('Short descriptive title for the scheduled task'),
        prompt: z.string().min(1).max(32_000).describe('Prompt sent to the AI agent each time the task runs'),
        scheduleKind: z
            .enum(['daily', 'weekly', 'monthly', 'interval', 'cron', 'once'])
            .describe('Schedule type: daily, weekly, monthly, interval, cron, or once'),
        hour: z.number().int().min(0).max(23).optional().describe('Hour (0-23) for daily/weekly/monthly schedules'),
        minute: z.number().int().min(0).max(59).optional().describe('Minute (0-59) for daily/weekly/monthly schedules (defaults to 0)'),
        weekdaysOnly: z.boolean().optional().describe('For daily schedules: run Monday-Friday only'),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional().describe('For weekly schedules: 0=Sun..6=Sat'),
        dayOfMonth: z.number().int().min(1).max(31).optional().describe('For monthly schedules: day of month (1-31)'),
        everyMinutes: z.number().int().min(5).max(43_200).optional().describe('For interval schedules: run every N minutes (5..43200)'),
        cronExpression: z.string().min(9).max(128).optional().describe('For cron schedules: standard 5-field cron expression (min hour dom mon dow)'),
        runAt: z.string().optional().describe('For once schedules: ISO-8601 timestamp in the future (e.g. 2026-12-01T09:00:00+08:00)'),
        timezone: z.string().min(1).max(64).optional().describe('IANA timezone (defaults to the machine local timezone, e.g. Asia/Shanghai)'),
        machineId: z.string().min(1).max(128).optional().describe('Target machine ID (defaults to current session machine)'),
        directory: z.string().min(1).max(4096).optional().describe('Working directory on target machine (defaults to current session directory)'),
        agent: ScheduledTaskAgentSchema.optional().describe('AI agent to run (defaults to current session agent)'),
        qoderBuild: ScheduledTaskQoderBuildSchema.optional().describe('For qoder agent: intl or cn'),
        modelMode: z.string().max(128).optional().describe(
            'Optional model mode encoding model and optional reasoning effort (e.g. "model" or "model:high"; call orchestrator_get_context to see available modelModes per provider). Defaults to the current session model and reasoning effort when targeting the same agent; pass "default" for the agent default.',
        ),
        permissionMode: z.string().max(64).optional().describe('Permission mode (defaults to unattended mode for the chosen agent)'),
        sessionMode: ScheduledTaskSessionModeSchema.optional().describe('Session mode: "new" creates a fresh session per run (default); "new_archive" creates a fresh session and auto-archives it on success; "reuse" continues the same conversation'),
        reuseCurrentSession: z.boolean().optional().describe('When true, sets sessionMode="reuse" and binds this scheduled task to continue the current chat session'),
        useWorktree: z.boolean().optional().describe('When true, creates an isolated Git worktree branch for each run'),
        offlinePolicy: ScheduledTaskOfflinePolicySchema.optional().describe('Behavior when target machine is offline: "catch_up" (default) or "skip"'),
        overlapPolicy: ScheduledTaskOverlapPolicySchema.optional().describe('Behavior if the previous run is still active (or the reuse session is busy): "skip" (default) drops the new run; "queue" keeps one waiting run that fires once the task is free (later slots merge into it)'),
        timeoutSec: z.number().int().min(60).max(86_400).optional().describe('Inactivity timeout in seconds with no new session messages while running (default 3600)'),
        enabled: z.boolean().optional().describe('Whether the task is enabled immediately (default true)'),
    },
};

export const SCHEDULED_TASK_LIST_TOOL_SCHEMA = {
    title: 'List Scheduled Tasks',
    description: 'List and decrypt Happy Next scheduled tasks for the current account, including their schedules, next run times, and last run status.',
    inputSchema: {
        machineId: z.string().min(1).max(128).optional().describe('Optional filter by target machine ID'),
        includeDisabled: z.boolean().optional().describe('Whether to include paused/disabled tasks (default true)'),
    },
};

export const SCHEDULED_TASK_UPDATE_TOOL_SCHEMA = {
    title: 'Update Scheduled Task',
    description: 'Update an existing Happy Next scheduled task (pause/resume, change schedule, prompt, title, session mode, or worktree isolation).',
    inputSchema: {
        taskId: z.string().min(1).max(128).describe('ID of the scheduled task to update'),
        enabled: z.boolean().optional().describe('Enable or pause the task'),
        title: z.string().min(1).max(160).optional().describe('New task title'),
        prompt: z.string().min(1).max(32_000).optional().describe('New prompt'),
        scheduleKind: z
            .enum(['daily', 'weekly', 'monthly', 'interval', 'cron', 'once'])
            .optional()
            .describe('New schedule kind (must provide matching schedule fields when set)'),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        weekdaysOnly: z.boolean().optional(),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
        dayOfMonth: z.number().int().min(1).max(31).optional(),
        everyMinutes: z.number().int().min(5).max(43_200).optional(),
        cronExpression: z.string().min(9).max(128).optional(),
        runAt: z.string().optional(),
        timezone: z.string().min(1).max(64).optional().describe('New IANA timezone'),
        modelMode: z.string().max(128).optional().describe(
            'New model mode encoding model and optional reasoning effort (e.g. "model" or "model:high", or "default" to reset to the agent default)',
        ),
        permissionMode: z.string().max(64).optional().describe('New permission mode for scheduled runs'),
        sessionMode: ScheduledTaskSessionModeSchema.optional().describe('"new", "new_archive", or "reuse"'),
        useWorktree: z.boolean().optional().describe('Whether to create an isolated Git worktree per run'),
        offlinePolicy: ScheduledTaskOfflinePolicySchema.optional(),
        overlapPolicy: ScheduledTaskOverlapPolicySchema.optional(),
        timeoutSec: z.number().int().min(60).max(86_400).optional(),
    },
};

export const SCHEDULED_TASK_DELETE_TOOL_SCHEMA = {
    title: 'Delete Scheduled Task',
    description: 'Permanently delete a Happy Next scheduled task by taskId. Ask for user confirmation before deleting unless the user explicitly requested deletion.',
    inputSchema: {
        taskId: z.string().min(1).max(128).describe('ID of the scheduled task to delete'),
    },
};

export interface McpScheduleFields {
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
 * Converts flat LLM-friendly MCP schedule arguments into a validated `ScheduleSpec`.
 */
export function buildScheduleSpecFromMcpArgs(args: McpScheduleFields): ScheduleSpec {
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
