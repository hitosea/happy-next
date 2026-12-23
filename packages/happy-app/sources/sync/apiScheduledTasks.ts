import { randomUUID } from 'expo-crypto';
import type { AuthCredentials } from '@/auth/tokenStorage';
import { getServerUrl } from './serverConfig';
import type { Encryption } from './encryption/encryption';
import type { ScheduledTaskDot } from '@/utils/scheduledTaskDot';
import {
    ManualTriggerEnvelopeSchema,
    ScheduledRunResultEnvelopeSchema,
    ScheduledTaskEnvelopeSchema,
    type ScheduleSpec,
    type ScheduledTaskAgent,
    type ScheduledTaskDooTaskActions,
    type ScheduledTaskEnvelope,
    type ScheduledTaskExternalContext,
    type ScheduledTaskInactiveKind,
    type ScheduledTaskNotifyPolicy,
    type ScheduledTaskOfflinePolicy,
    type ScheduledTaskOverlapPolicy,
    type ScheduledTaskQoderBuild,
    type ScheduledTaskRunStatus,
    type ScheduledTaskSessionMode,
    type ScheduledTaskTriggerType,
} from 'happy-wire';

export interface RawScheduledTask {
    id: string;
    machineId: string;
    enabled: boolean;
    scheduleKind: ScheduleSpec['kind'];
    scheduleSpec: ScheduleSpec;
    timezone: string;
    nextRunAt: string | null;
    lastRunAt: string | null;
    lastRunStatus: ScheduledTaskRunStatus | null;
    lastViewedAt?: string | null;
    overlapPolicy: ScheduledTaskOverlapPolicy;
    offlinePolicy: ScheduledTaskOfflinePolicy;
    offlineGraceSec: number;
    timeoutSec: number;
    notifyPolicy: ScheduledTaskNotifyPolicy;
    sessionMode: ScheduledTaskSessionMode;
    reuseSessionId: string | null;
    externalSource: 'dootask' | 'github' | null;
    externalResourceId: string | null;
    sealedPayload: string;
    payloadVersion: number;
    createdAt: string;
    updatedAt: string;
}

export interface RawScheduledTaskRun {
    id: string;
    taskId: string;
    machineId: string;
    triggerType: ScheduledTaskTriggerType;
    scheduledFor: string;
    status: ScheduledTaskRunStatus;
    sessionId: string | null;
    startedAt: string | null;
    finishedAt: string | null;
    errorCode: string | null;
    sealedResult: string | null;
    createdAt: string;
    updatedAt: string;
}

export interface DecryptedScheduledTask extends Omit<RawScheduledTask, 'sealedPayload'> {
    envelope: ScheduledTaskEnvelope | null;
}

export interface DecryptedScheduledTaskRun extends Omit<RawScheduledTaskRun, 'sealedResult'> {
    outputSummary: string | null;
    errorMessage: string | null;
}

export interface ScheduledTaskInput {
    machineId: string;
    enabled?: boolean;
    scheduleSpec: ScheduleSpec;
    timezone: string;
    overlapPolicy?: ScheduledTaskOverlapPolicy;
    offlinePolicy?: ScheduledTaskOfflinePolicy;
    offlineGraceSec?: number;
    timeoutSec?: number;
    notifyPolicy?: ScheduledTaskNotifyPolicy;
    sessionMode?: ScheduledTaskSessionMode;
    reuseSessionId?: string | null;
    title: string;
    prompt: string;
    directory: string;
    useWorktree?: boolean;
    agent: ScheduledTaskAgent;
    qoderBuild?: ScheduledTaskQoderBuild;
    modelMode?: string;
    permissionMode: string;
    externalContext?: ScheduledTaskExternalContext;
    dootaskActions?: ScheduledTaskDooTaskActions;
}

async function openTaskList(rawTasks: RawScheduledTask[], encryption: Encryption): Promise<DecryptedScheduledTask[]> {
    if (rawTasks.length === 0) return [];
    const opened = await encryption.openOrchestrator(rawTasks.map((t) => t.sealedPayload));
    return rawTasks.map((raw, index) => {
        const parsed = ScheduledTaskEnvelopeSchema.safeParse(opened[index]);
        const { sealedPayload: _sealed, ...rest } = raw;
        return {
            ...rest,
            envelope: parsed.success ? parsed.data : null,
        };
    });
}

async function openRunList(rawRuns: RawScheduledTaskRun[], encryption: Encryption): Promise<DecryptedScheduledTaskRun[]> {
    if (rawRuns.length === 0) return [];
    const sealedIndices: number[] = [];
    const sealedValues: string[] = [];
    rawRuns.forEach((run, i) => {
        if (run.sealedResult) {
            sealedIndices.push(i);
            sealedValues.push(run.sealedResult);
        }
    });
    const opened = sealedValues.length > 0 ? await encryption.openOrchestrator(sealedValues) : [];
    const openedByIndex = new Map<number, unknown>();
    sealedIndices.forEach((runIndex, i) => {
        openedByIndex.set(runIndex, opened[i]);
    });

    return rawRuns.map((raw, i) => {
        const { sealedResult: _sealed, ...rest } = raw;
        const candidate = openedByIndex.get(i);
        const parsed = candidate ? ScheduledRunResultEnvelopeSchema.safeParse(candidate) : null;
        const valid = parsed?.success && parsed.data.taskId === raw.taskId && parsed.data.runId === raw.id
            ? parsed.data
            : null;
        return {
            ...rest,
            outputSummary: valid?.outputSummary ?? null,
            errorMessage: valid?.errorMessage ?? null,
        };
    });
}

function buildEnvelope(taskId: string, version: number, input: ScheduledTaskInput): ScheduledTaskEnvelope {
    return ScheduledTaskEnvelopeSchema.parse({
        kind: 'scheduled-task',
        version,
        taskId,
        machineId: input.machineId,
        schedule: input.scheduleSpec,
        timezone: input.timezone,
        offlinePolicy: input.offlinePolicy ?? 'catch_up',
        offlineGraceSec: input.offlineGraceSec ?? 3600,
        title: input.title,
        taskType: 'agent',
        prompt: input.prompt,
        directory: input.directory,
        useWorktree: input.useWorktree ?? false,
        agent: input.agent,
        ...(input.qoderBuild ? { qoderBuild: input.qoderBuild } : {}),
        ...(input.modelMode ? { modelMode: input.modelMode } : {}),
        permissionMode: input.permissionMode,
        sessionMode: input.sessionMode ?? 'new',
        timeoutSec: input.timeoutSec ?? 3600,
        ...(input.externalContext ? { externalContext: input.externalContext } : {}),
        ...(input.dootaskActions ? { dootaskActions: input.dootaskActions } : {}),
    });
}

export class ScheduledTaskApiError extends Error {
    readonly status: number;

    constructor(message: string, status: number) {
        super(message);
        this.name = 'ScheduledTaskApiError';
        this.status = status;
    }
}

async function apiRequest<T>(
    credentials: AuthCredentials,
    path: string,
    init: RequestInit = {},
): Promise<T> {
    const serverUrl = getServerUrl();
    const response = await fetch(`${serverUrl}${path}`, {
        ...init,
        headers: {
            'Authorization': `Bearer ${credentials.token}`,
            ...(init.body ? { 'Content-Type': 'application/json' } : {}),
            ...(init.headers || {}),
        },
    });
    const text = await response.text();
    const json = text ? JSON.parse(text) : {};
    if (!response.ok) {
        throw new ScheduledTaskApiError(json?.error || `Request failed (${response.status})`, response.status);
    }
    return json as T;
}

export const DEFAULT_SCHEDULED_TASKS_PAGE_SIZE = 30;

export type { ScheduledTaskInactiveKind };
export type ScheduledTaskTab = 'enabled' | 'inactive';
export type ScheduledTaskInactiveFilter = 'all' | ScheduledTaskInactiveKind;
export type ScheduledTaskListBucket =
    | 'enabled'
    | 'inactive'
    | 'inactive_completed'
    | 'inactive_paused';

export interface ScheduledTasksPage {
    tasks: DecryptedScheduledTask[];
    hasMore: boolean;
    nextCursor: string | null;
}

export interface ScheduledTasksSummary {
    enabledCount: number;
    inactiveCount: number;
    inactiveCompletedCount?: number;
    inactivePausedCount?: number;
    unreadCount: number;
    dot: ScheduledTaskDot;
    enabledDot?: ScheduledTaskDot;
    inactiveDot?: ScheduledTaskDot;
    hasRunning: boolean;
    pendingReuseSessionIds: string[];
}

export async function fetchScheduledTasks(
    credentials: AuthCredentials,
    encryption: Encryption,
    filter?: {
        machineId?: string;
        externalSource?: 'dootask' | 'github';
        externalResourceId?: string;
        reuseSessionId?: string;
        enabled?: boolean;
    },
): Promise<DecryptedScheduledTask[]> {
    const qs = new URLSearchParams();
    if (filter?.machineId) qs.set('machineId', filter.machineId);
    if (filter?.externalSource) qs.set('externalSource', filter.externalSource);
    if (filter?.externalResourceId) qs.set('externalResourceId', filter.externalResourceId);
    if (filter?.reuseSessionId) qs.set('reuseSessionId', filter.reuseSessionId);
    if (filter?.enabled !== undefined) qs.set('enabled', filter.enabled ? 'true' : 'false');
    const query = qs.toString();
    const data = await apiRequest<{ tasks: RawScheduledTask[] }>(
        credentials,
        `/v1/scheduled-tasks${query ? `?${query}` : ''}`,
    );
    return openTaskList(data.tasks ?? [], encryption);
}

export async function fetchScheduledTasksPage(
    credentials: AuthCredentials,
    encryption: Encryption,
    options: {
        enabled: boolean;
        inactiveKind?: ScheduledTaskInactiveKind;
        limit?: number;
        beforeCursor?: string;
        machineId?: string;
    },
): Promise<ScheduledTasksPage> {
    const limit = options.limit ?? DEFAULT_SCHEDULED_TASKS_PAGE_SIZE;
    const qs = new URLSearchParams();
    qs.set('enabled', options.enabled ? 'true' : 'false');
    if (!options.enabled && options.inactiveKind) {
        qs.set('inactiveKind', options.inactiveKind);
    }
    qs.set('limit', String(limit));
    if (options.beforeCursor) {
        qs.set('beforeCursor', options.beforeCursor);
    }
    if (options.machineId) {
        qs.set('machineId', options.machineId);
    }
    const data = await apiRequest<{
        tasks: RawScheduledTask[];
        hasMore?: boolean;
        nextCursor?: string | null;
    }>(
        credentials,
        `/v1/scheduled-tasks?${qs.toString()}`,
    );
    const decrypted = await openTaskList(data.tasks ?? [], encryption);
    if (typeof data.hasMore !== 'boolean') {
        const filtered = decrypted.filter((t) => t.enabled === options.enabled);
        return {
            tasks: filtered,
            hasMore: false,
            nextCursor: null,
        };
    }
    const hasMore = data.hasMore;
    const nextCursor = hasMore && typeof data.nextCursor === 'string'
        ? data.nextCursor
        : null;
    return {
        tasks: decrypted,
        hasMore,
        nextCursor,
    };
}

export async function fetchScheduledTasksSummary(
    credentials: AuthCredentials,
): Promise<ScheduledTasksSummary> {
    return apiRequest<ScheduledTasksSummary>(
        credentials,
        '/v1/scheduled-tasks/summary',
    );
}

export const DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE = 10;

export interface ScheduledTaskRunsPage {
    runs: DecryptedScheduledTaskRun[];
    hasMore: boolean;
    nextCursor: string | null;
}

export interface ScheduledTaskDetailResponse {
    task: DecryptedScheduledTask;
    runs: DecryptedScheduledTaskRun[];
    runsHasMore: boolean;
    runsNextCursor: string | null;
    runsTotalCount: number | null;
}

export async function fetchScheduledTaskDetail(
    credentials: AuthCredentials,
    encryption: Encryption,
    taskId: string,
    runsLimit = DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE,
): Promise<ScheduledTaskDetailResponse> {
    const data = await apiRequest<{
        task: RawScheduledTask;
        runs: RawScheduledTaskRun[];
        runsHasMore?: boolean;
        runsNextCursor?: string | null;
        runsTotalCount?: number;
    }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}?runsLimit=${runsLimit}`,
    );
    const [tasks, runs] = await Promise.all([
        openTaskList([data.task], encryption),
        openRunList(data.runs ?? [], encryption),
    ]);
    const runsHasMore = typeof data.runsHasMore === 'boolean'
        ? data.runsHasMore
        : runs.length >= runsLimit;
    const runsNextCursor = typeof data.runsNextCursor === 'string'
        ? data.runsNextCursor
        : (runsHasMore ? runs[runs.length - 1]?.id ?? null : null);
    const runsTotalCount = typeof data.runsTotalCount === 'number' ? data.runsTotalCount : null;
    return {
        task: tasks[0],
        runs,
        runsHasMore,
        runsNextCursor,
        runsTotalCount,
    };
}

export async function fetchScheduledTaskRuns(
    credentials: AuthCredentials,
    encryption: Encryption,
    taskId: string,
    options?: { limit?: number; beforeId?: string },
): Promise<ScheduledTaskRunsPage> {
    const limit = options?.limit ?? DEFAULT_SCHEDULED_TASK_RUNS_PAGE_SIZE;
    const qs = new URLSearchParams();
    qs.set('limit', String(limit));
    if (options?.beforeId) {
        qs.set('beforeId', options.beforeId);
    }
    const data = await apiRequest<{
        runs: RawScheduledTaskRun[];
        hasMore?: boolean;
        nextCursor?: string | null;
    }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}/runs?${qs.toString()}`,
    );
    const runs = await openRunList(data.runs ?? [], encryption);
    const hasMore = Boolean(data.hasMore);
    const nextCursor = typeof data.nextCursor === 'string'
        ? data.nextCursor
        : (hasMore ? runs[runs.length - 1]?.id ?? null : null);
    return { runs, hasMore, nextCursor };
}

export async function createScheduledTask(
    credentials: AuthCredentials,
    encryption: Encryption,
    input: ScheduledTaskInput,
): Promise<DecryptedScheduledTask> {
    const taskId = `st_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const envelope = buildEnvelope(taskId, 1, input);
    const sealedPayload = await encryption.sealOrchestrator(envelope);
    const data = await apiRequest<{ task: RawScheduledTask }>(
        credentials,
        '/v1/scheduled-tasks',
        {
            method: 'POST',
            body: JSON.stringify({
                id: taskId,
                machineId: input.machineId,
                enabled: input.enabled ?? true,
                scheduleSpec: input.scheduleSpec,
                timezone: input.timezone,
                overlapPolicy: input.overlapPolicy ?? 'skip',
                offlinePolicy: input.offlinePolicy ?? 'catch_up',
                offlineGraceSec: input.offlineGraceSec ?? 3600,
                timeoutSec: input.timeoutSec ?? 3600,
                notifyPolicy: input.notifyPolicy ?? 'on_error',
                sessionMode: input.sessionMode ?? 'new',
                reuseSessionId: input.sessionMode === 'reuse' ? (input.reuseSessionId ?? null) : null,
                externalSource: input.externalContext?.source ?? null,
                externalResourceId: input.externalContext?.resourceId ?? null,
                sealedPayload,
                payloadVersion: 1,
            }),
        },
    );
    const [task] = await openTaskList([data.task], encryption);
    return task;
}

export async function updateScheduledTask(
    credentials: AuthCredentials,
    encryption: Encryption,
    taskId: string,
    patch: {
        enabled?: boolean;
        reuseSessionId?: string | null;
        fullInput?: ScheduledTaskInput;
        nextPayloadVersion?: number;
    },
): Promise<DecryptedScheduledTask> {
    const body: Record<string, unknown> = {};
    if (patch.enabled !== undefined) {
        body.enabled = patch.enabled;
    }
    if (patch.reuseSessionId !== undefined) {
        body.reuseSessionId = patch.reuseSessionId;
    }
    if (patch.fullInput) {
        const version = patch.nextPayloadVersion ?? 2;
        const envelope = buildEnvelope(taskId, version, patch.fullInput);
        body.machineId = patch.fullInput.machineId;
        body.scheduleSpec = patch.fullInput.scheduleSpec;
        body.timezone = patch.fullInput.timezone;
        body.overlapPolicy = patch.fullInput.overlapPolicy ?? 'skip';
        body.offlinePolicy = patch.fullInput.offlinePolicy ?? 'catch_up';
        body.offlineGraceSec = patch.fullInput.offlineGraceSec ?? 3600;
        body.timeoutSec = patch.fullInput.timeoutSec ?? 3600;
        body.notifyPolicy = patch.fullInput.notifyPolicy ?? 'on_error';
        body.sessionMode = patch.fullInput.sessionMode ?? 'new';
        body.externalSource = patch.fullInput.externalContext?.source ?? null;
        body.externalResourceId = patch.fullInput.externalContext?.resourceId ?? null;
        body.sealedPayload = await encryption.sealOrchestrator(envelope);
        body.payloadVersion = version;
    }

    const data = await apiRequest<{ task: RawScheduledTask }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}`,
        {
            method: 'PATCH',
            body: JSON.stringify(body),
        },
    );
    const [task] = await openTaskList([data.task], encryption);
    return task;
}

export async function deleteScheduledTask(
    credentials: AuthCredentials,
    taskId: string,
): Promise<void> {
    await apiRequest<{ deleted: boolean }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}`,
        { method: 'DELETE' },
    );
}

export async function triggerScheduledTaskNow(
    credentials: AuthCredentials,
    encryption: Encryption,
    taskId: string,
    machineId: string,
): Promise<DecryptedScheduledTaskRun> {
    const manualEnvelope = ManualTriggerEnvelopeSchema.parse({
        kind: 'scheduled-task-manual',
        sealId: randomUUID(),
        taskId,
        machineId,
        createdAt: Date.now(),
    });
    const manualTriggerSeal = await encryption.sealOrchestrator(manualEnvelope);
    const data = await apiRequest<{ run: RawScheduledTaskRun }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}/trigger`,
        {
            method: 'POST',
            body: JSON.stringify({ manualTriggerSeal }),
        },
    );
    const [run] = await openRunList([data.run], encryption);
    return run;
}

export async function cancelScheduledTaskRun(
    credentials: AuthCredentials,
    encryption: Encryption,
    runId: string,
): Promise<DecryptedScheduledTaskRun> {
    const data = await apiRequest<{ run: RawScheduledTaskRun }>(
        credentials,
        `/v1/scheduled-tasks/runs/${encodeURIComponent(runId)}/cancel`,
        { method: 'POST' },
    );
    const [run] = await openRunList([data.run], encryption);
    return run;
}

export async function markScheduledTaskViewed(
    credentials: AuthCredentials,
    taskId: string,
): Promise<{ taskId: string; lastViewedAt: string }> {
    return apiRequest<{ taskId: string; lastViewedAt: string }>(
        credentials,
        `/v1/scheduled-tasks/${encodeURIComponent(taskId)}/viewed`,
        { method: 'POST' },
    );
}

export async function markAllScheduledTasksViewed(
    credentials: AuthCredentials,
    taskIds?: readonly string[],
): Promise<{ updated: Array<{ taskId: string; lastViewedAt: string }> }> {
    return apiRequest<{ updated: Array<{ taskId: string; lastViewedAt: string }> }>(
        credentials,
        '/v1/scheduled-tasks/viewed-all',
        {
            method: 'POST',
            body: JSON.stringify(taskIds ? { taskIds } : {}),
        },
    );
}
