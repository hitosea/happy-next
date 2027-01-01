/**
 * Session Bridge Action Handlers for Orchestrator (`orch.*`) and Scheduled Tasks (`schedule.*`).
 *
 * All validation, callback-ledger settlement, and server RPC calls live here in one place
 * so `happy orch ...` and `happy schedule ...` CLI commands run cleanly inside the live
 * session process with full session context (sessionId, machineId, cwd, encryption, RPC).
 */

import { z } from 'zod';
import { MODEL_MODE_DEFAULT, PERMISSION_MODES_BY_AGENT, PermissionModeSchema } from 'happy-wire';
import type { ApiSessionClient } from '@/api/apiSession';
import { ORCHESTRATOR_PROVIDERS, compactShellTasks } from '@/orchestrator/common';
import { fillMachineModelModes } from '@/orchestrator/machineModelModes';
import {
    ORCHESTRATOR_EXEC_INPUT_SCHEMA,
    ORCHESTRATOR_TRANSFER_INPUT_SCHEMA,
    RUN_CANCEL_INPUT_SCHEMA,
    RUN_LIST_INPUT_SCHEMA,
    RUN_READ_INPUT_SCHEMA,
} from '@/orchestrator/actionSchemas';
import {
    buildScheduleSpecFromArgs,
    SCHEDULED_TASK_CANCEL_RUN_INPUT_SCHEMA,
    SCHEDULED_TASK_CREATE_INPUT_SCHEMA,
    SCHEDULED_TASK_DELETE_INPUT_SCHEMA,
    SCHEDULED_TASK_LIST_INPUT_SCHEMA,
    SCHEDULED_TASK_MARK_READ_INPUT_SCHEMA,
    SCHEDULED_TASK_RUNS_INPUT_SCHEMA,
    SCHEDULED_TASK_TRIGGER_INPUT_SCHEMA,
    SCHEDULED_TASK_UPDATE_INPUT_SCHEMA,
} from '@/scheduledTasks/actionSchemas';
import {
    SessionBridgeActionError,
    type SessionBridgeActionHandler,
} from './sessionBridge';
import {
    enforceCrossMachinePolicy,
    fetchMachineDirectory,
    loadActiveCrossMachinePolicy,
    resolveScheduledTaskMachineId,
    resolveSessionMachineId,
    resolveSubsessionMachineIds,
} from './crossMachineGuard';
import { MAX_PEER_READ_MAX_CHARS } from './sessionPeer';

function describeRequestError(error: unknown): string {
    const serverData = (error as any)?.response?.data;
    if (typeof serverData === 'string' && serverData.trim()) {
        return serverData;
    }
    if (serverData && typeof serverData === 'object') {
        if (typeof serverData.error === 'string' && serverData.error.trim()) {
            return serverData.error;
        }
        try {
            return JSON.stringify(serverData);
        } catch {
            // fall through
        }
    }
    return error instanceof Error ? error.message : String(error);
}

function parseActionArgs<T extends Record<string, z.ZodTypeAny>>(
    shape: T,
    rawArgs: Record<string, unknown>,
): z.infer<z.ZodObject<T>> {
    const result = z.object(shape).safeParse(rawArgs);
    if (!result.success) {
        const issues = result.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`);
        throw new SessionBridgeActionError(
            'invalid_arguments',
            `Invalid arguments: ${issues.join('; ')}`,
            { statusCode: 400, details: { issues: result.error.issues } },
        );
    }
    return result.data;
}

function compactTasksResponse(response: any, taskId?: string) {
    const tasks: any[] | undefined = response?.data?.tasks;
    if (!tasks) {
        return response;
    }
    const compacted = compactShellTasks(taskId ? tasks.filter((task) => task.taskId === taskId) : tasks);
    return { ...response, data: { ...response.data, tasks: compacted } };
}

function settleShownRun(client: ApiSessionClient, response: any, signal: AbortSignal): void {
    const data = response?.data;
    const shown = data?.terminal === true && !signal.aborted && data.tasks?.length === data.run?.summary?.total;
    if (shown) {
        void client.orchestratorCallbacksAck([{ runId: data.runId, knownAt: data.run.updatedAt }]);
    }
}

function wrapActionError(code: string, prefix: string, error: unknown): never {
    if (error instanceof SessionBridgeActionError) {
        throw error;
    }
    const explicitCode = typeof (error as any)?.code === 'string' && (error as any).code.length > 0
        ? (error as any).code as string
        : code;
    const explicitDetails = (error as any)?.details;
    const responseData = (error as any)?.response?.data;
    const details = explicitDetails !== undefined
        ? explicitDetails
        : (responseData && typeof responseData === 'object' ? responseData : undefined);
    const isClientRefusal = explicitCode === 'session_busy'
        || explicitCode === 'session_private'
        || explicitCode === 'self_call_not_allowed'
        || explicitCode === 'peer_call_limit_reached'
        || explicitCode === 'notify_rate_limited'
        || explicitCode === 'directory_not_found'
        || explicitCode === 'subsession_depth_limit_reached'
        || explicitCode === 'subsession_not_found'
        || explicitCode === 'subsession_archived'
        || explicitCode === 'not_a_subsession'
        || explicitCode === 'session_offline'
        || explicitCode === 'session_not_found'
        || explicitCode === 'scheduled_task_not_found'
        || explicitCode === 'invalid_arguments';
    throw new SessionBridgeActionError(
        explicitCode,
        isClientRefusal ? describeRequestError(error) : `${prefix}: ${describeRequestError(error)}`,
        {
            statusCode: explicitCode === 'invalid_arguments'
                ? 400
                : (explicitCode === 'session_not_found' || explicitCode === 'scheduled_task_not_found')
                    ? 404
                    : explicitCode === 'notify_rate_limited'
                        ? 429
                        : (isClientRefusal ? 409 : 500),
            ...(details !== undefined ? { details } : {}),
        },
    );
}

/**
 * Registers the 8 `orch.*` and 4 `schedule.*` session bridge actions into `actions`.
 * Every session gets them: there is no separate worker role anymore.
 */
export function registerPlatformSessionBridgeActions(
    actions: Map<string, SessionBridgeActionHandler>,
): void {
    // ─── Shared Environment Context ───────────────────────────────────────
    const handleContext: SessionBridgeActionHandler = async (rawArgs, { client }) => {
        try {
            const metadata = client.getMetadataSnapshot();
            const filterMachineId = typeof rawArgs.machineId === 'string' && rawArgs.machineId.trim().length > 0
                ? rawArgs.machineId.trim()
                : undefined;
            const currentAgent = metadata?.flavor === 'qoder' && metadata?.qoderBuild === 'cn'
                ? 'qodercn'
                : (metadata?.flavor ?? null);
            const fallback = {
                controllerSessionId: client.sessionId,
                currentAgent,
                machineId: metadata?.machineId ?? null,
                workingDirectory: metadata?.path ?? null,
                notificationsMuted: client.isNotificationsMuted(),
                defaults: {
                    mode: 'async',
                    maxConcurrency: 2,
                    retryMaxAttempts: 1,
                    retryBackoffMs: 0,
                },
                providers: ORCHESTRATOR_PROVIDERS,
                permissionModes: PermissionModeSchema.options,
                permissionModesByAgent: PERMISSION_MODES_BY_AGENT,
                modelModes: Object.fromEntries(ORCHESTRATOR_PROVIDERS.map((provider) => [provider, [MODEL_MODE_DEFAULT]])),
                machines: [],
            };
            try {
                const response = await client.orchestratorGetContext();
                const data = response?.data ?? null;
                if (data) {
                    const allMachines = await fillMachineModelModes(
                        data.machines ?? [],
                        (method, params, timeoutMs) => client.callMachineRpc(method, params, timeoutMs),
                    );
                    const machines = filterMachineId
                        ? allMachines.filter((m: any) => m.machineId === filterMachineId)
                        : allMachines;
                    const currentMachine = allMachines.find((m: any) => m.machineId === metadata?.machineId);
                    return {
                        ...fallback,
                        defaults: data.defaults ?? fallback.defaults,
                        providers: currentMachine?.providers ?? data.providers ?? fallback.providers,
                        modelModes: currentMachine?.modelModes ?? data.modelModes ?? fallback.modelModes,
                        machines,
                    };
                }
            } catch {
                // fallback to local-only context for backward compatibility
            }
            return fallback;
        } catch (error) {
            wrapActionError('context_failed', 'Failed to load environment context', error);
        }
    };
    actions.set('context', handleContext);

    const handleExec: SessionBridgeActionHandler = async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(ORCHESTRATOR_EXEC_INPUT_SCHEMA, rawArgs);
        let machineIds: 'all_online' | string[] | undefined = args.allOnline ? ('all_online' as const) : args.machineIds;
        if (!machineIds) {
            throw new SessionBridgeActionError('invalid_arguments', 'Pass machineIds, or allOnline: true', { statusCode: 400 });
        }
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                let targetMachineIds: string[];
                let machineLabels: Record<string, string> | undefined;
                if (machineIds === 'all_online') {
                    const dir = await fetchMachineDirectory(client);
                    targetMachineIds = dir.onlineMachineIds;
                    machineLabels = dir.machineLabels;
                    if (targetMachineIds.length > 0) {
                        // Lock targets to the evaluated snapshot to prevent TOCTOU drift
                        machineIds = targetMachineIds;
                    }
                } else {
                    targetMachineIds = machineIds;
                }
                await enforceCrossMachinePolicy(client, {
                    capability: 'exec',
                    actionName: 'exec',
                    targetMachineIds,
                    machineLabels,
                    command: args.command,
                    summary: args.title
                        ? `exec: ${args.title}`
                        : `exec: ${args.command.length > 120 ? `${args.command.slice(0, 120)}…` : args.command}`,
                    signal,
                    policy: activePolicy,
                });
            }
            const response = await client.orchestratorExec({
                command: args.command,
                machineIds,
                workingDirectory: args.workingDirectory,
                timeoutMs: args.timeoutMs,
                waitMs: args.waitMs,
                maxConcurrency: args.maxConcurrency,
                title: args.title,
                controllerSessionId: client.sessionId,
            });
            const result = compactTasksResponse(response);
            settleShownRun(client, result, signal);
            return result?.data ?? result;
        } catch (error) {
            wrapActionError('exec_failed', 'Failed to run the command', error);
        }
    };
    actions.set('exec', handleExec);

    const handleTransfer: SessionBridgeActionHandler = async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(ORCHESTRATOR_TRANSFER_INPUT_SCHEMA, rawArgs);
        const toMachineIds = args.allOnline ? ('all_online' as const) : args.toMachineIds;
        if (!toMachineIds) {
            throw new SessionBridgeActionError('invalid_arguments', 'Pass toMachineIds, or allOnline: true', { statusCode: 400 });
        }
        const currentMachineId = client.getMetadataSnapshot()?.machineId;
        if (!currentMachineId && [args.fromMachineId, ...(args.toMachineIds ?? [])].includes('current')) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'This session does not know its machine, so "current" cannot be used; pass machine IDs from `happy context`',
                { statusCode: 400 },
            );
        }
        const resolveMachineId = (machineId: string) => (machineId === 'current' ? currentMachineId! : machineId);
        const resolvedFromMachineId = resolveMachineId(args.fromMachineId);
        let resolvedToMachineIds: 'all_online' | string[] = toMachineIds === 'all_online'
            ? toMachineIds
            : toMachineIds.map(resolveMachineId);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                let machineLabels: Record<string, string> | undefined;
                let expandedToIds: string[];
                if (resolvedToMachineIds === 'all_online') {
                    const dir = await fetchMachineDirectory(client);
                    expandedToIds = dir.onlineMachineIds;
                    machineLabels = dir.machineLabels;
                    if (expandedToIds.length > 0) {
                        resolvedToMachineIds = expandedToIds;
                    }
                } else {
                    expandedToIds = resolvedToMachineIds;
                }
                await enforceCrossMachinePolicy(client, {
                    capability: 'transfer',
                    actionName: 'transfer',
                    targetMachineIds: [resolvedFromMachineId, ...expandedToIds],
                    machineLabels,
                    fromPath: args.fromPath,
                    toPath: args.toPath,
                    summary: args.title
                        ? `transfer: ${args.title}`
                        : `transfer: ${args.fromPath} -> ${args.toPath}`,
                    signal,
                    policy: activePolicy,
                });
            }
            const response = await client.orchestratorTransfer({
                from: { machineId: resolvedFromMachineId, path: args.fromPath },
                to: {
                    machineIds: resolvedToMachineIds,
                    path: args.toPath,
                },
                overwrite: args.overwrite,
                timeoutMs: args.timeoutMs,
                waitMs: args.waitMs,
                title: args.title,
                controllerSessionId: client.sessionId,
            });
            settleShownRun(client, response, signal);
            return response?.data ?? response;
        } catch (error) {
            wrapActionError('transfer_failed', 'Failed to transfer', error);
        }
    };
    actions.set('transfer', handleTransfer);

    // ─── Async Exec / Transfer Runs (`happy run`) ──────────────────────────
    actions.set('run.read', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(RUN_READ_INPUT_SCHEMA, rawArgs);
        try {
            const { cursor: _cursor, changed: _changed, ...data } = (await client.orchestratorPend(args.runId)).data;
            const wrapped = compactTasksResponse({
                ok: true,
                data: {
                    ...data,
                    next: data.terminal
                        ? undefined
                        : { hint: 'Not finished. End your turn and await <orchestrator-callback>; do not poll.', runId: args.runId },
                },
            }, args.taskId);
            settleShownRun(client, wrapped, signal);
            return wrapped.data;
        } catch (error) {
            wrapActionError('run_read_failed', 'Failed to read run status', error);
        }
    });

    actions.set('run.list', async (rawArgs, { client }) => {
        const args = parseActionArgs(RUN_LIST_INPUT_SCHEMA, rawArgs);
        try {
            const response = await client.orchestratorListRuns({
                status: args.status,
                limit: args.limit,
                cursor: args.cursor,
            });
            return response?.data ?? response;
        } catch (error) {
            wrapActionError('run_list_failed', 'Failed to list runs', error);
        }
    });

    actions.set('run.cancel', async (rawArgs, { client }) => {
        const args = parseActionArgs(RUN_CANCEL_INPUT_SCHEMA, rawArgs);
        try {
            const response = await client.orchestratorCancel(args.runId, { reason: args.reason });
            return response?.data ?? response;
        } catch (error) {
            wrapActionError('run_cancel_failed', 'Failed to cancel run', error);
        }
    });

    // ─── Scheduled Tasks ───────────────────────────────────────────────────
    actions.set('schedule.list', async (rawArgs, { client }) => {
        const args = parseActionArgs(SCHEDULED_TASK_LIST_INPUT_SCHEMA, rawArgs);
        try {
            const tasks = await client.scheduledTaskList({
                machineId: args.machineId,
                includeDisabled: args.includeDisabled,
                unreadOnly: args.unreadOnly,
            });
            return { tasks };
        } catch (error) {
            wrapActionError('schedule_list_failed', 'Failed to list scheduled tasks', error);
        }
    });

    actions.set('schedule.summary', async (_rawArgs, { client }) => {
        try {
            return await client.scheduledTaskSummary();
        } catch (error) {
            wrapActionError('schedule_summary_failed', 'Failed to fetch scheduled tasks summary', error);
        }
    });

    actions.set('schedule.mark-read', async (rawArgs, { client }) => {
        const args = parseActionArgs(SCHEDULED_TASK_MARK_READ_INPUT_SCHEMA, rawArgs);
        if (!args.all && !args.taskId && (!args.taskIds || args.taskIds.length === 0)) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass taskId, taskIds, or --all.',
                { statusCode: 400 },
            );
        }
        try {
            return await client.scheduledTaskMarkRead(args);
        } catch (error) {
            wrapActionError('schedule_mark_read_failed', 'Failed to mark scheduled task(s) as read', error);
        }
    });

    actions.set('schedule.runs', async (rawArgs, { client }) => {
        const args = parseActionArgs(SCHEDULED_TASK_RUNS_INPUT_SCHEMA, rawArgs);
        try {
            return await client.scheduledTaskRuns(args);
        } catch (error) {
            wrapActionError('schedule_runs_failed', 'Failed to fetch scheduled task runs', error);
        }
    });

    actions.set('schedule.trigger', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(SCHEDULED_TASK_TRIGGER_INPUT_SCHEMA, rawArgs);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineId = await resolveScheduledTaskMachineId(client, args.taskId);
                if (targetMachineId) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'schedule',
                        actionName: 'schedule.trigger',
                        targetMachineIds: [targetMachineId],
                        summary: `schedule.trigger: ${args.taskId}`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            return await client.scheduledTaskTrigger(args.taskId);
        } catch (error) {
            wrapActionError('schedule_trigger_failed', 'Failed to trigger scheduled task', error);
        }
    });

    actions.set('schedule.cancel', async (rawArgs, { client }) => {
        const args = parseActionArgs(SCHEDULED_TASK_CANCEL_RUN_INPUT_SCHEMA, rawArgs);
        try {
            return await client.scheduledTaskCancelRun(args.runId);
        } catch (error) {
            wrapActionError('schedule_cancel_failed', 'Failed to cancel scheduled task run', error);
        }
    });

    actions.set('schedule.create', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(SCHEDULED_TASK_CREATE_INPUT_SCHEMA, rawArgs);
        try {
            if (args.machineId) {
                await enforceCrossMachinePolicy(client, {
                    capability: 'schedule',
                    actionName: 'schedule.create',
                    targetMachineIds: [args.machineId],
                    summary: `schedule.create: ${args.title}`,
                    signal,
                });
            }
            const scheduleSpec = buildScheduleSpecFromArgs(args);
            const normalizedAgent = args.agent === 'qodercn' ? 'qoder' : args.agent;
            const normalizedQoderBuild = args.agent === 'qodercn'
                ? (args.qoderBuild ?? 'cn')
                : args.qoderBuild;
            const task = await client.scheduledTaskCreate({
                title: args.title,
                prompt: args.prompt,
                scheduleSpec,
                timezone: args.timezone,
                machineId: args.machineId,
                directory: args.directory,
                agent: normalizedAgent,
                qoderBuild: normalizedQoderBuild,
                modelMode: args.modelMode,
                permissionMode: args.permissionMode,
                sessionMode: args.sessionMode,
                reuseCurrentSession: args.reuseCurrentSession,
                useWorktree: args.useWorktree,
                offlinePolicy: args.offlinePolicy,
                overlapPolicy: args.overlapPolicy,
                timeoutSec: args.timeoutSec,
                enabled: args.enabled,
            });
            return { task };
        } catch (error) {
            wrapActionError('schedule_create_failed', 'Failed to create scheduled task', error);
        }
    });

    actions.set('schedule.update', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(SCHEDULED_TASK_UPDATE_INPUT_SCHEMA, rawArgs);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineId = await resolveScheduledTaskMachineId(client, args.taskId);
                if (targetMachineId) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'schedule',
                        actionName: 'schedule.update',
                        targetMachineIds: [targetMachineId],
                        summary: `schedule.update: ${args.title ?? args.taskId}`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            const scheduleSpec = args.scheduleKind
                ? buildScheduleSpecFromArgs({
                    scheduleKind: args.scheduleKind,
                    hour: args.hour,
                    minute: args.minute,
                    weekdaysOnly: args.weekdaysOnly,
                    daysOfWeek: args.daysOfWeek,
                    dayOfMonth: args.dayOfMonth,
                    everyMinutes: args.everyMinutes,
                    cronExpression: args.cronExpression,
                    runAt: args.runAt,
                })
                : undefined;
            const task = await client.scheduledTaskUpdate({
                taskId: args.taskId,
                enabled: args.enabled,
                title: args.title,
                prompt: args.prompt,
                scheduleSpec,
                timezone: args.timezone,
                modelMode: args.modelMode,
                permissionMode: args.permissionMode,
                sessionMode: args.sessionMode,
                useWorktree: args.useWorktree,
                offlinePolicy: args.offlinePolicy,
                overlapPolicy: args.overlapPolicy,
                timeoutSec: args.timeoutSec,
            });
            return { task };
        } catch (error) {
            wrapActionError('schedule_update_failed', 'Failed to update scheduled task', error);
        }
    });

    actions.set('schedule.delete', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs(SCHEDULED_TASK_DELETE_INPUT_SCHEMA, rawArgs);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineId = await resolveScheduledTaskMachineId(client, args.taskId);
                if (targetMachineId) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'schedule',
                        actionName: 'schedule.delete',
                        targetMachineIds: [targetMachineId],
                        summary: `schedule.delete: ${args.taskId}`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            return await client.scheduledTaskDelete(args.taskId);
        } catch (error) {
            wrapActionError('schedule_delete_failed', 'Failed to delete scheduled task', error);
        }
    });

    // ─── Cross-Session Peer Protocol (`happy session`) ────────────────────
    actions.set('session.list', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            activeOnly: z.boolean().optional(),
            peersOnly: z.boolean().optional(),
            unreadOnly: z.boolean().optional(),
            machineId: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(200).optional(),
            includeSelf: z.boolean().optional(),
        }, rawArgs);
        try {
            return await client.peerListSessions(args);
        } catch (error) {
            wrapActionError('session_list_failed', 'Failed to list sessions', error);
        }
    });

    const assertValidReadRange = (args: { afterSeq?: number; beforeSeq?: number; seq?: number }) => {
        if (args.afterSeq !== undefined && args.beforeSeq !== undefined) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Cannot specify both afterSeq and beforeSeq.',
                { statusCode: 400 },
            );
        }
        if (args.seq !== undefined && (args.afterSeq !== undefined || args.beforeSeq !== undefined)) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Cannot combine seq with afterSeq or beforeSeq.',
                { statusCode: 400 },
            );
        }
    };

    actions.set('session.read', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            sessionId: z.string().min(1),
            limit: z.number().int().min(1).max(100).optional(),
            afterSeq: z.number().int().min(0).optional(),
            beforeSeq: z.number().int().min(1).optional(),
            seq: z.number().int().min(0).optional(),
            charOffset: z.number().int().min(0).optional(),
            maxChars: z.number().int().min(1).max(MAX_PEER_READ_MAX_CHARS).optional(),
            includeMessages: z.boolean().optional(),
        }, rawArgs);
        assertValidReadRange(args);
        try {
            return await client.peerReadSession(args);
        } catch (error) {
            wrapActionError('session_read_failed', 'Failed to read session messages', error);
        }
    });

    actions.set('session.send', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs({
            sessionId: z.string().min(1),
            message: z.string().min(1).max(32_000),
            modelMode: z.string().min(1).max(128).optional(),
            permissionMode: PermissionModeSchema.optional(),
        }, rawArgs);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineId = await resolveSessionMachineId(client, args.sessionId);
                if (targetMachineId) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'session',
                        actionName: 'session.send',
                        targetMachineIds: [targetMachineId],
                        summary: `session.send -> ${args.sessionId}`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            const result = await client.peerSendToSession(args);
            const { ok: _ok, ...rest } = result;
            return rest;
        } catch (error) {
            wrapActionError('session_send_failed', 'Failed to send cross-session message', error);
        }
    });

    actions.set('session.create', async (rawArgs, { client, signal }) => {
        const normalizedRaw: Record<string, unknown> = {
            ...rawArgs,
            ...(rawArgs.notificationsMuted === undefined && typeof rawArgs.muted === 'boolean'
                ? { notificationsMuted: rawArgs.muted }
                : rawArgs.notificationsMuted === undefined && typeof rawArgs.mute === 'boolean'
                    ? { notificationsMuted: rawArgs.mute }
                    : {}),
        };
        const args = parseActionArgs({
            machineId: z.string().min(1).optional(),
            directory: z.string().min(1).optional(),
            agent: z.enum(['claude', 'codex', 'gemini', 'antigravity', 'deepseek', 'qoder', 'qodercn']).optional(),
            qoderBuild: z.enum(['intl', 'cn']).optional(),
            title: z.string().min(1).max(160).optional(),
            createDirectory: z.boolean().optional(),
            useWorktree: z.boolean().optional(),
            prompt: z.string().min(1).max(32_000).optional(),
            modelMode: z.string().min(1).max(128).optional(),
            permissionMode: PermissionModeSchema.optional(),
            notificationsMuted: z.boolean().optional(),
        }, normalizedRaw);
        try {
            if (args.machineId) {
                await enforceCrossMachinePolicy(client, {
                    capability: 'session',
                    actionName: 'session.create',
                    targetMachineIds: [args.machineId],
                    summary: args.title
                        ? `session.create: ${args.title}`
                        : `session.create (${args.agent ?? 'default'})`,
                    signal,
                });
            }
            return await client.peerCreateSession(args);
        } catch (error) {
            wrapActionError('session_create_failed', 'Failed to create session', error);
        }
    });

    actions.set('session.mute', async (rawArgs, { client }) => {
        const normalizedRaw: Record<string, unknown> = {
            ...rawArgs,
            ...(rawArgs.muted === undefined && typeof rawArgs.notificationsMuted === 'boolean'
                ? { muted: rawArgs.notificationsMuted }
                : rawArgs.muted === undefined && typeof rawArgs.mute === 'boolean'
                    ? { muted: rawArgs.mute }
                    : {}),
        };
        const args = parseActionArgs({
            sessionId: z.string().min(1).optional(),
            muted: z.boolean().optional(),
        }, normalizedRaw);
        try {
            const targetSessionId = args.sessionId ?? client.sessionId;
            if (args.muted === undefined) {
                if (targetSessionId !== client.sessionId) {
                    throw new SessionBridgeActionError(
                        'invalid_arguments',
                        'Pass --on/--mute or --off/--unmute (or JSON `muted: true|false`) to update another session.',
                        { statusCode: 400 },
                    );
                }
                return {
                    sessionId: client.sessionId,
                    notificationsMuted: client.isNotificationsMuted(),
                };
            }
            return await client.peerSetNotificationsMuted(targetSessionId, args.muted);
        } catch (error) {
            wrapActionError('session_mute_failed', 'Failed to update session notification mute state', error);
        }
    });

    actions.set('session.privacy', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            private: z.boolean().optional(),
        }, rawArgs);
        try {
            if (args.private !== undefined) {
                const peerPrivate = await client.setPeerPrivacy(args.private);
                return {
                    sessionId: client.sessionId,
                    peerPrivate,
                };
            }
            return {
                sessionId: client.sessionId,
                peerPrivate: client.isPeerPrivate(),
            };
        } catch (error) {
            wrapActionError('session_privacy_failed', 'Failed to update session privacy', error);
        }
    });

    actions.set('session.rename', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            title: z.string().trim().min(1).max(160),
            pinned: z.boolean().optional(),
        }, rawArgs);
        try {
            const result = await client.renameSessionTitle(args.title, { pinned: args.pinned ?? true });
            return {
                sessionId: client.sessionId,
                title: result.title,
                pinned: result.pinned,
            };
        } catch (error) {
            wrapActionError('session_rename_failed', 'Failed to rename session', error);
        }
    });

    actions.set('session.mark-read', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            sessionId: z.string().min(1).optional(),
            sessionIds: z.array(z.string().min(1)).min(1).max(200).optional(),
            all: z.boolean().optional(),
            self: z.boolean().optional(),
            unread: z.boolean().optional(),
            machineId: z.string().min(1).optional(),
            includeSelf: z.boolean().optional(),
        }, rawArgs);
        if (args.all && args.unread) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Cannot combine --all with --unread.',
                { statusCode: 400 },
            );
        }
        try {
            if (args.all) {
                return await client.peerMarkAllSessionsRead({
                    machineId: args.machineId,
                    includeSelf: args.includeSelf ?? true,
                });
            }
            const explicitIds = [...new Set([
                ...(args.self ? [client.sessionId] : []),
                ...(args.sessionId ? [args.sessionId] : []),
                ...(args.sessionIds ?? []),
            ])];
            if (explicitIds.length === 0) {
                throw new SessionBridgeActionError(
                    'invalid_arguments',
                    'Pass sessionId, sessionIds, --self, or --all.',
                    { statusCode: 400 },
                );
            }
            if (explicitIds.length === 1) {
                return await client.peerMarkSessionRead(explicitIds[0], { unread: args.unread });
            }
            const settled = await Promise.allSettled(
                explicitIds.map((id) => client.peerMarkSessionRead(id, { unread: args.unread })),
            );
            const results: Array<{
                sessionId: string;
                completionDismissedAt: number | null;
                unread: boolean;
                status: string;
                deferredUntilTurnEnd?: boolean;
            }> = [];
            const failed: Array<{ sessionId: string; error: string; code?: string }> = [];
            settled.forEach((entry, idx) => {
                const id = explicitIds[idx];
                if (entry.status === 'fulfilled') {
                    results.push(entry.value);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                    });
                }
            });
            return {
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError('session_mark_read_failed', 'Failed to update session read state', error);
        }
    });

    const resolveArchivePolicyOption = (cascade?: boolean, parentOnly?: boolean): 'default' | 'cascade' | 'parent-only' => {
        if (cascade && parentOnly) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Cannot combine --cascade and --parent-only.',
                { statusCode: 400 },
            );
        }
        return cascade ? 'cascade' : parentOnly ? 'parent-only' : 'default';
    };

    const handleSessionControl = (action: 'stop' | 'archive'): SessionBridgeActionHandler => async (rawArgs, { client, signal }) => {
        const args = parseActionArgs({
            sessionId: z.string().min(1).optional(),
            sessionIds: z.array(z.string().min(1)).min(1).max(32).optional(),
            self: z.boolean().optional(),
            cascade: z.boolean().optional(),
            parentOnly: z.boolean().optional(),
        }, rawArgs);
        const archivePolicy = action === 'archive' ? resolveArchivePolicyOption(args.cascade, args.parentOnly) : 'default';
        const archiveControlOpts = action === 'archive' && archivePolicy !== 'default' ? { archivePolicy } : undefined;
        const targetIds = [...new Set([
            ...(args.self ? [client.sessionId] : []),
            ...(args.sessionId ? [args.sessionId] : []),
            ...(args.sessionIds ?? []),
        ])];
        if (targetIds.length === 0) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass sessionId, sessionIds, or --self.',
                { statusCode: 400 },
            );
        }
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const nonSelfIds = targetIds.filter((id) => id !== client.sessionId);
                if (nonSelfIds.length > 0) {
                    const resolvedMachines = await Promise.all(
                        nonSelfIds.map((id) => resolveSessionMachineId(client, id)),
                    );
                    const targetMachineIds = [...new Set(resolvedMachines.filter((m): m is string => Boolean(m)))];
                    if (targetMachineIds.length > 0) {
                        await enforceCrossMachinePolicy(client, {
                            capability: 'session',
                            actionName: `session.${action}`,
                            targetMachineIds,
                            summary: `session.${action} -> ${nonSelfIds.join(', ')}`,
                            signal,
                            policy: activePolicy,
                        });
                    }
                }
            }
            if (targetIds.length === 1) {
                const res = archiveControlOpts
                    ? await client.peerSessionControl(targetIds[0], action, archiveControlOpts)
                    : await client.peerSessionControl(targetIds[0], action);
                const { ok: _ok, ...rest } = res;
                return rest;
            }
            const settled = await Promise.allSettled(
                targetIds.map((id) => (
                    archiveControlOpts
                        ? client.peerSessionControl(id, action, archiveControlOpts)
                        : client.peerSessionControl(id, action)
                )),
            );
            const results: Array<{ sessionId: string; action: 'stop' | 'archive'; status: string }> = [];
            const failed: Array<{ sessionId: string; error: string; code?: string; details?: unknown }> = [];
            settled.forEach((entry, idx) => {
                const id = targetIds[idx];
                if (entry.status === 'fulfilled') {
                    const { ok: _ok, ...rest } = entry.value;
                    results.push(rest);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                        ...(reason?.details !== undefined ? { details: reason.details } : {}),
                    });
                }
            });
            return {
                action,
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError(
                action === 'stop' ? 'session_stop_failed' : 'session_archive_failed',
                `Failed to ${action} session`,
                error,
            );
        }
    };

    actions.set('session.stop', handleSessionControl('stop'));
    actions.set('session.archive', handleSessionControl('archive'));

    // ─── First-Class Subsessions (`happy subsession`) ─────────────────────
    const subsessionPermissionModeSchema = z.preprocess(
        (val) => {
            if (val === undefined || val === null) return undefined;
            if (typeof val === 'string') {
                const trimmed = val.trim();
                return trimmed === '' ? undefined : trimmed;
            }
            return val;
        },
        z.enum(['default', 'yolo'], {
            errorMap: () => ({
                message: 'Subsession permissionMode only allows "default" or "yolo" (or omit). "yolo" automatically maps to the target agent\'s highest autonomous mode (claude: bypassPermissions, codex: full-auto, others: yolo).',
            }),
        }).optional(),
    );

    const subsessionTaskSchema = z.object({
        machineId: z.string().min(1).optional(),
        directory: z.string().min(1).optional(),
        agent: z.enum(['claude', 'codex', 'gemini', 'antigravity', 'deepseek', 'qoder', 'qodercn']).optional(),
        qoderBuild: z.enum(['intl', 'cn']).optional(),
        title: z.string().min(1).max(160).optional(),
        createDirectory: z.boolean().optional(),
        useWorktree: z.boolean().optional(),
        prompt: z.string().min(1).max(65_536),
        modelMode: z.string().min(1).max(128).optional(),
        permissionMode: subsessionPermissionModeSchema,
        notificationsMuted: z.boolean().optional(),
    });

    const normalizeSubsessionTask = (entry: unknown): unknown => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return entry;
        }
        const obj = entry as Record<string, unknown>;
        return {
            ...obj,
            ...(obj.agent === undefined && typeof obj.provider === 'string' ? { agent: obj.provider } : {}),
            ...(obj.directory === undefined && typeof obj.workingDirectory === 'string'
                ? { directory: obj.workingDirectory }
                : obj.directory === undefined && typeof obj.cwd === 'string'
                    ? { directory: obj.cwd }
                    : {}),
            ...(obj.modelMode === undefined && typeof obj.model === 'string' ? { modelMode: obj.model } : {}),
            ...(obj.prompt === undefined && typeof obj.message === 'string'
                ? { prompt: obj.message }
                : obj.prompt === undefined && typeof obj.msg === 'string'
                    ? { prompt: obj.msg }
                    : {}),
            ...(obj.notificationsMuted === undefined && typeof obj.muted === 'boolean'
                ? { notificationsMuted: obj.muted }
                : obj.notificationsMuted === undefined && typeof obj.mute === 'boolean'
                    ? { notificationsMuted: obj.mute }
                    : {}),
        };
    };

    actions.set('subsession.create', async (rawArgs, { client, signal }) => {
        const rawTasks = Array.isArray((rawArgs as any).tasks)
            ? (rawArgs as any).tasks
            : [rawArgs];
        const normalized = {
            tasks: rawTasks.map(normalizeSubsessionTask),
        };
        const args = parseActionArgs({
            tasks: z.array(subsessionTaskSchema).min(1).max(32),
        }, normalized);
        try {
            const explicitTargets = args.tasks
                .map((task) => task.machineId)
                .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
            if (explicitTargets.length > 0) {
                await enforceCrossMachinePolicy(client, {
                    capability: 'session',
                    actionName: 'subsession.create',
                    targetMachineIds: explicitTargets,
                    summary: args.tasks.length === 1 && args.tasks[0].title
                        ? `subsession.create: ${args.tasks[0].title}`
                        : `subsession.create (${args.tasks.length} task${args.tasks.length > 1 ? 's' : ''})`,
                    signal,
                });
            }
            return await client.subsessionCreate(args.tasks);
        } catch (error) {
            wrapActionError('subsession_create_failed', 'Failed to create subsession', error);
        }
    });

    actions.set('subsession.list', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            activeOnly: z.boolean().optional(),
            unreadOnly: z.boolean().optional(),
            batchId: z.string().min(1).optional(),
            limit: z.number().int().min(1).max(200).optional(),
        }, rawArgs);
        try {
            return await client.subsessionList(args);
        } catch (error) {
            wrapActionError('subsession_list_failed', 'Failed to list subsessions', error);
        }
    });

    actions.set('subsession.read', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            subsessionId: z.string().min(1),
            limit: z.number().int().min(1).max(100).optional(),
            afterSeq: z.number().int().min(0).optional(),
            beforeSeq: z.number().int().min(1).optional(),
            seq: z.number().int().min(0).optional(),
            charOffset: z.number().int().min(0).optional(),
            maxChars: z.number().int().min(1).max(MAX_PEER_READ_MAX_CHARS).optional(),
            includeMessages: z.boolean().optional(),
        }, rawArgs);
        assertValidReadRange(args);
        try {
            return await client.subsessionRead(args);
        } catch (error) {
            wrapActionError('subsession_read_failed', 'Failed to read subsession messages', error);
        }
    });

    actions.set('subsession.send', async (rawArgs, { client, signal }) => {
        const args = parseActionArgs({
            subsessionId: z.string().min(1),
            message: z.string().min(1).max(65_536),
            modelMode: z.string().min(1).max(128).optional(),
            permissionMode: subsessionPermissionModeSchema,
        }, rawArgs);
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineIds = await resolveSubsessionMachineIds(client, [args.subsessionId]);
                if (targetMachineIds.length > 0) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'session',
                        actionName: 'subsession.send',
                        targetMachineIds,
                        summary: `subsession.send -> ${args.subsessionId}`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            const result = await client.subsessionSend(args);
            const { ok: _ok, depth: _depth, maxDepth: _maxDepth, ...rest } = result;
            return rest;
        } catch (error) {
            wrapActionError('subsession_send_failed', 'Failed to send message to subsession', error);
        }
    });

    const handleSubsessionControl = (action: 'stop' | 'archive'): SessionBridgeActionHandler => async (rawArgs, { client, signal }) => {
        const args = parseActionArgs({
            subsessionId: z.string().min(1).optional(),
            subsessionIds: z.array(z.string().min(1)).min(1).max(32).optional(),
            batchId: z.string().min(1).optional(),
            cascade: z.boolean().optional(),
            parentOnly: z.boolean().optional(),
        }, rawArgs);
        const archivePolicy = action === 'archive' ? resolveArchivePolicyOption(args.cascade, args.parentOnly) : 'default';
        const archiveControlOpts = action === 'archive' && archivePolicy !== 'default' ? { archivePolicy } : undefined;
        const explicitIds = [...new Set([
            ...(args.subsessionId ? [args.subsessionId] : []),
            ...(args.subsessionIds ?? []),
        ])];
        if (explicitIds.length === 0 && !args.batchId) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass subsessionId, subsessionIds, or batchId.',
                { statusCode: 400 },
            );
        }
        try {
            const activePolicy = await loadActiveCrossMachinePolicy(client);
            if (activePolicy) {
                const targetMachineIds = await resolveSubsessionMachineIds(client, explicitIds, args.batchId);
                if (targetMachineIds.length > 0) {
                    await enforceCrossMachinePolicy(client, {
                        capability: 'session',
                        actionName: `subsession.${action}`,
                        targetMachineIds,
                        summary: args.batchId
                            ? `subsession.${action} (batch ${args.batchId})`
                            : `subsession.${action} (${explicitIds.length})`,
                        signal,
                        policy: activePolicy,
                    });
                }
            }
            if (!args.batchId && explicitIds.length === 1) {
                const res = archiveControlOpts
                    ? await client.subsessionControl(explicitIds[0], action, archiveControlOpts)
                    : await client.subsessionControl(explicitIds[0], action);
                const { ok: _ok, ...rest } = res;
                return rest;
            }
            let targetIds = explicitIds;
            if (args.batchId) {
                const listed = await client.subsessionList({
                    activeOnly: action === 'stop',
                    batchId: args.batchId,
                    limit: 200,
                });
                const batchIds = listed.subsessions
                    .filter((s) => !(action === 'archive' && s.status === 'archived'))
                    .map((s) => s.sessionId);
                targetIds = [...new Set([...targetIds, ...batchIds])];
            }
            if (targetIds.length === 0) {
                return {
                    action,
                    ...(args.batchId ? { batchId: args.batchId } : {}),
                    results: [],
                };
            }
            const settled = await Promise.allSettled(
                targetIds.map((id) => (
                    archiveControlOpts
                        ? client.subsessionControl(id, action, archiveControlOpts)
                        : client.subsessionControl(id, action)
                )),
            );
            const results: Array<{ sessionId: string; action: 'stop' | 'archive'; status: string }> = [];
            const failed: Array<{ sessionId: string; error: string; code?: string; details?: unknown }> = [];
            settled.forEach((entry, idx) => {
                const id = targetIds[idx];
                if (entry.status === 'fulfilled') {
                    const { ok: _ok, ...rest } = entry.value;
                    results.push(rest);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                        ...(reason?.details !== undefined ? { details: reason.details } : {}),
                    });
                }
            });
            return {
                action,
                ...(args.batchId ? { batchId: args.batchId } : {}),
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError(
                action === 'stop' ? 'subsession_stop_failed' : 'subsession_archive_failed',
                `Failed to ${action} subsession`,
                error,
            );
        }
    };

    actions.set('subsession.stop', handleSubsessionControl('stop'));
    actions.set('subsession.archive', handleSubsessionControl('archive'));

    const runSubsessionTargetFanOut = async <TItem>(opts: {
        client: ApiSessionClient;
        subsessionId?: string;
        subsessionIds?: string[];
        batchId?: string;
        batchFilter?: (sub: { sessionId: string; status: string }) => boolean;
        envelope: Record<string, unknown>;
        errorCode: string;
        errorMessage: string;
        runOne: (id: string) => Promise<TItem>;
        projectBatchItem?: (item: TItem) => Record<string, unknown>;
    }): Promise<unknown> => {
        const explicitIds = [...new Set([
            ...(opts.subsessionId ? [opts.subsessionId] : []),
            ...(opts.subsessionIds ?? []),
        ])];
        if (explicitIds.length === 0 && !opts.batchId) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass subsessionId, subsessionIds, or batchId.',
                { statusCode: 400 },
            );
        }
        try {
            if (!opts.batchId && explicitIds.length === 1) {
                return await opts.runOne(explicitIds[0]);
            }
            let targetIds = explicitIds;
            if (opts.batchId) {
                const listed = await opts.client.subsessionList({
                    batchId: opts.batchId,
                    activeOnly: true,
                    limit: 200,
                });
                const matched = opts.batchFilter
                    ? listed.subsessions.filter(opts.batchFilter)
                    : listed.subsessions;
                targetIds = [...new Set([...targetIds, ...matched.map((s) => s.sessionId)])];
            }
            if (targetIds.length === 0) {
                return {
                    ...opts.envelope,
                    ...(opts.batchId ? { batchId: opts.batchId } : {}),
                    results: [],
                };
            }
            const settled = await Promise.allSettled(targetIds.map((id) => opts.runOne(id)));
            const results: unknown[] = [];
            const failed: Array<{ sessionId: string; error: string; code?: string }> = [];
            settled.forEach((entry, idx) => {
                const id = targetIds[idx];
                if (entry.status === 'fulfilled') {
                    results.push(opts.projectBatchItem ? opts.projectBatchItem(entry.value) : entry.value);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                    });
                }
            });
            return {
                ...opts.envelope,
                ...(opts.batchId ? { batchId: opts.batchId } : {}),
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError(opts.errorCode, opts.errorMessage, error);
        }
    };

    const handleSubsessionPermissionDecision = (decision: 'approved' | 'denied'): SessionBridgeActionHandler => async (rawArgs, { client }) => {
        const args = parseActionArgs({
            subsessionId: z.string().min(1).optional(),
            subsessionIds: z.array(z.string().min(1)).min(1).max(32).optional(),
            batchId: z.string().min(1).optional(),
            requestId: z.string().min(1).optional(),
            reason: z.string().max(1000).optional(),
        }, rawArgs);
        return runSubsessionTargetFanOut({
            client,
            subsessionId: args.subsessionId,
            subsessionIds: args.subsessionIds,
            batchId: args.batchId,
            batchFilter: (s) => s.status === 'awaiting_approval',
            envelope: { action: 'permission-decision', decision },
            errorCode: decision === 'approved' ? 'subsession_approve_failed' : 'subsession_deny_failed',
            errorMessage: `Failed to ${decision === 'approved' ? 'approve' : 'deny'} subsession permission request`,
            runOne: (id) => client.subsessionDecidePermission(id, {
                decision,
                requestId: args.requestId,
                reason: args.reason,
            }),
            projectBatchItem: (item) => ({
                sessionId: item.sessionId,
                requestId: item.requestId,
                tool: item.tool,
                decision: item.decision,
            }),
        });
    };

    actions.set('subsession.approve', handleSubsessionPermissionDecision('approved'));
    actions.set('subsession.deny', handleSubsessionPermissionDecision('denied'));

    actions.set('subsession.permission-mode', async (rawArgs, { client }) => {
        const normalizedRaw: Record<string, unknown> = {
            ...rawArgs,
            ...(rawArgs.mode === undefined && typeof rawArgs.permissionMode === 'string'
                ? { mode: rawArgs.permissionMode }
                : {}),
        };
        const args = parseActionArgs({
            subsessionId: z.string().min(1).optional(),
            subsessionIds: z.array(z.string().min(1)).min(1).max(32).optional(),
            batchId: z.string().min(1).optional(),
            mode: z.string().min(1),
        }, normalizedRaw);
        return runSubsessionTargetFanOut({
            client,
            subsessionId: args.subsessionId,
            subsessionIds: args.subsessionIds,
            batchId: args.batchId,
            envelope: { action: 'permission-mode', mode: args.mode },
            errorCode: 'subsession_permission_mode_failed',
            errorMessage: 'Failed to update subsession permission mode',
            runOne: (id) => client.subsessionSetPermissionMode(id, args.mode),
            projectBatchItem: (item) => ({
                sessionId: item.sessionId,
                permissionMode: item.permissionMode,
            }),
        });
    });

    actions.set('subsession.mute', async (rawArgs, { client }) => {
        const normalizedRaw: Record<string, unknown> = {
            ...rawArgs,
            ...(rawArgs.muted === undefined && typeof rawArgs.notificationsMuted === 'boolean'
                ? { muted: rawArgs.notificationsMuted }
                : rawArgs.muted === undefined && typeof rawArgs.mute === 'boolean'
                    ? { muted: rawArgs.mute }
                    : {}),
        };
        const args = parseActionArgs({
            subsessionId: z.string().min(1).optional(),
            subsessionIds: z.array(z.string().min(1)).min(1).max(32).optional(),
            batchId: z.string().min(1).optional(),
            muted: z.boolean(),
        }, normalizedRaw);
        const explicitIds = [...new Set([
            ...(args.subsessionId ? [args.subsessionId] : []),
            ...(args.subsessionIds ?? []),
        ])];
        if (explicitIds.length === 0 && !args.batchId) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass subsessionId, subsessionIds, or batchId.',
                { statusCode: 400 },
            );
        }
        try {
            if (!args.batchId && explicitIds.length === 1) {
                return await client.peerSetNotificationsMuted(explicitIds[0], args.muted, { asParent: true });
            }
            let targetIds = explicitIds;
            if (args.batchId) {
                const listed = await client.subsessionList({
                    batchId: args.batchId,
                    limit: 200,
                });
                const batchIds = listed.subsessions.map((s) => s.sessionId);
                targetIds = [...new Set([...targetIds, ...batchIds])];
            }
            if (targetIds.length === 0) {
                return {
                    notificationsMuted: args.muted,
                    ...(args.batchId ? { batchId: args.batchId } : {}),
                    results: [],
                };
            }
            const settled = await Promise.allSettled(
                targetIds.map((id) => client.peerSetNotificationsMuted(id, args.muted, { asParent: true })),
            );
            const results: Array<{ sessionId: string; notificationsMuted: boolean }> = [];
            const failed: Array<{ sessionId: string; error: string; code?: string }> = [];
            settled.forEach((entry, idx) => {
                const id = targetIds[idx];
                if (entry.status === 'fulfilled') {
                    results.push(entry.value);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                    });
                }
            });
            return {
                notificationsMuted: args.muted,
                ...(args.batchId ? { batchId: args.batchId } : {}),
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError('subsession_mute_failed', 'Failed to update subsession notification mute state', error);
        }
    });

    actions.set('subsession.mark-read', async (rawArgs, { client }) => {
        const args = parseActionArgs({
            subsessionId: z.string().min(1).optional(),
            subsessionIds: z.array(z.string().min(1)).min(1).max(200).optional(),
            batchId: z.string().min(1).optional(),
            all: z.boolean().optional(),
            unread: z.boolean().optional(),
        }, rawArgs);
        if (args.all && args.unread) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Cannot combine --all with --unread.',
                { statusCode: 400 },
            );
        }
        const explicitIds = [...new Set([
            ...(args.subsessionId ? [args.subsessionId] : []),
            ...(args.subsessionIds ?? []),
        ])];
        if (explicitIds.length === 0 && !args.batchId && !args.all) {
            throw new SessionBridgeActionError(
                'invalid_arguments',
                'Pass subsessionId, subsessionIds, --batch, or --all.',
                { statusCode: 400 },
            );
        }
        try {
            if (!args.batchId && !args.all && explicitIds.length === 1) {
                return await client.peerMarkSessionRead(explicitIds[0], { unread: args.unread, asParent: true });
            }
            let targetIds = explicitIds;
            if (args.batchId || args.all) {
                const listed = await client.subsessionList({
                    activeOnly: true,
                    ...(args.batchId ? { batchId: args.batchId } : {}),
                    ...(args.all && !args.batchId ? { unreadOnly: true } : {}),
                    limit: 200,
                });
                const selectedIds = listed.subsessions
                    .filter((s) => (args.unread || args.all ? true : s.unread !== false))
                    .map((s) => s.sessionId);
                targetIds = [...new Set([...targetIds, ...selectedIds])];
            }
            if (targetIds.length === 0) {
                return {
                    ...(args.all ? { all: true } : {}),
                    ...(args.batchId ? { batchId: args.batchId } : {}),
                    updatedCount: 0,
                    results: [],
                };
            }
            const settled = await Promise.allSettled(
                targetIds.map((id) => client.peerMarkSessionRead(id, { unread: args.unread, asParent: true })),
            );
            const results: Array<{
                sessionId: string;
                completionDismissedAt: number | null;
                unread: boolean;
                status: string;
                deferredUntilTurnEnd?: boolean;
            }> = [];
            const failed: Array<{ sessionId: string; error: string; code?: string }> = [];
            settled.forEach((entry, idx) => {
                const id = targetIds[idx];
                if (entry.status === 'fulfilled') {
                    results.push(entry.value);
                } else {
                    const reason = entry.reason;
                    failed.push({
                        sessionId: id,
                        error: reason instanceof Error ? reason.message : String(reason),
                        ...(typeof reason?.code === 'string' ? { code: reason.code } : {}),
                    });
                }
            });
            return {
                ...(args.all ? { all: true } : {}),
                ...(args.batchId ? { batchId: args.batchId } : {}),
                updatedCount: results.length,
                results,
                ...(failed.length > 0 ? { failed } : {}),
            };
        } catch (error) {
            wrapActionError('subsession_mark_read_failed', 'Failed to update subsession read state', error);
        }
    });

    actions.set('notify.send', async (rawArgs, { client }) => {
        const normalizedRaw: Record<string, unknown> = {
            ...rawArgs,
            ...(rawArgs.message === undefined && typeof rawArgs.text === 'string'
                ? { message: rawArgs.text }
                : {}),
            ...(rawArgs.urgency === undefined && rawArgs.urgent === true
                ? { urgency: 'urgent' }
                : {}),
        };
        const args = parseActionArgs({
            title: z.string().trim().min(1).max(200).optional(),
            message: z.string().trim().min(1).max(4000),
            urgency: z.enum(['normal', 'urgent']).optional(),
            repeatKey: z.string().trim().min(1).max(128).optional(),
            push: z.boolean().optional(),
            messageId: z.string().trim().min(1).max(128).optional(),
            messageSeq: z.number().int().nonnegative().optional(),
            messageLocalId: z.string().trim().min(1).max(128).optional(),
        }, normalizedRaw);
        try {
            return await client.sendInboxNotice({
                title: args.title,
                message: args.message,
                urgency: args.urgency,
                repeatKey: args.repeatKey,
                push: args.push,
                ...(args.messageId !== undefined ? { messageId: args.messageId } : {}),
                ...(args.messageSeq !== undefined ? { messageSeq: args.messageSeq } : {}),
                ...(args.messageLocalId !== undefined ? { messageLocalId: args.messageLocalId } : {}),
            });
        } catch (error) {
            wrapActionError('notify_send_failed', 'Failed to send inbox notification', error);
        }
    });
}
