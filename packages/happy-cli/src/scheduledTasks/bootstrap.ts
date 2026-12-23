import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configuration } from '@/configuration';
import type {
    ScheduledTaskEnvelope,
    ScheduledTaskExternalContext,
    ScheduledTaskNotifyPolicy,
    ScheduledTaskSessionMode,
    SessionScheduledTaskMetadata,
} from 'happy-wire';

export const HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV = 'HAPPY_SCHEDULED_TASK_BOOTSTRAP';

/**
 * Builds the effective user prompt for a scheduled task run, appending DooTask
 * linkage instructions when configured on the sealed envelope.
 */
export function buildScheduledEffectivePrompt(envelope: ScheduledTaskEnvelope): string {
    const actions = envelope.dootaskActions;
    const ctx = envelope.externalContext;
    if (!actions || !ctx || ctx.source !== 'dootask') {
        return envelope.prompt;
    }

    const instructions: string[] = [];
    if (actions.postSummaryToChat && ctx.resourceType === 'task') {
        instructions.push(`完成后请使用 DooTask MCP 工具将简洁的执行摘要发送到任务 #${ctx.resourceId} 的讨论群中。`);
    }
    if (actions.createTaskOnIssue) {
        const colPart = actions.createTaskOnIssue.columnId ? `（列 ID: ${actions.createTaskOnIssue.columnId}）` : '';
        instructions.push(`如发现阻断性异常或需要跟进的问题，请使用 DooTask MCP 在项目 #${actions.createTaskOnIssue.projectId}${colPart} 中创建跟进任务。`);
    }
    if (instructions.length === 0) {
        return envelope.prompt;
    }
    return `${envelope.prompt}\n\n[DooTask 联动指令]\n${instructions.join('\n')}`;
}

export interface ScheduledTaskBootstrap {
    taskId: string;
    runId: string;
    dispatchToken: string;
    prompt: string;
    title?: string;
    permissionMode: string;
    modelMode?: string;
    sessionMode?: ScheduledTaskSessionMode;
    notifyPolicy?: ScheduledTaskNotifyPolicy;
    externalContext?: ScheduledTaskExternalContext;
    sessionIcon?: string;
    /** True when daemon revived an existing reuse session in place for this run. */
    revivedInPlace?: boolean;
    /** Explicit notice shown when a reuse run could not revive prior context and had to start fresh. */
    contextResetNotice?: string;
}

let cachedBootstrap: ScheduledTaskBootstrap | null | undefined = undefined;

/**
 * Writes a one-shot 0600 JSON bootstrap file used by the daemon to pass sensitive
 * scheduled task prompt & metadata into the spawned session process without exposing
 * them via process arguments or environment variables.
 */
export function writeScheduledTaskBootstrap(data: ScheduledTaskBootstrap, dir?: string): string {
    const baseDir = dir ?? join(configuration.happyHomeDir, 'scheduled-bootstrap');
    mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const filePath = join(baseDir, `${data.runId}-${randomUUID()}.json`);
    writeFileSync(filePath, JSON.stringify(data), { mode: 0o600 });
    return filePath;
}

/**
 * Reads and immediately unlinks the scheduled task bootstrap file (cached per-process).
 */
export function readScheduledTaskBootstrap(): ScheduledTaskBootstrap | null {
    if (cachedBootstrap !== undefined) {
        return cachedBootstrap;
    }
    const filePath = process.env[HAPPY_SCHEDULED_TASK_BOOTSTRAP_ENV]?.trim();
    if (!filePath || !existsSync(filePath)) {
        cachedBootstrap = null;
        return null;
    }
    try {
        const raw = readFileSync(filePath, 'utf8');
        try {
            unlinkSync(filePath);
        } catch {
            // Best-effort cleanup
        }
        const parsed = JSON.parse(raw) as ScheduledTaskBootstrap;
        if (!parsed || typeof parsed.taskId !== 'string' || typeof parsed.runId !== 'string' || typeof parsed.prompt !== 'string') {
            cachedBootstrap = null;
            return null;
        }
        cachedBootstrap = parsed;
        return cachedBootstrap;
    } catch {
        cachedBootstrap = null;
        return null;
    }
}

export function resetScheduledTaskBootstrapCacheForTests(): void {
    cachedBootstrap = undefined;
}

let completionPushPolicy: ScheduledTaskNotifyPolicy | null = null;

/**
 * Sets the notify policy of the scheduled run this process is executing, or `null` once the session
 * moves past it. The session client sets it when a run starts (bootstrap or follow-up) and clears it
 * when the first turn after the run's completion starts, so the run's own ready push is covered but
 * later turns the user drives by hand notify normally.
 */
export function setScheduledTaskCompletionPushPolicy(policy: ScheduledTaskNotifyPolicy | null): void {
    completionPushPolicy = policy;
}

/**
 * A scheduled run only emits the normal turn-completion push when its `notifyPolicy` is `always`.
 * Under `on_error` or `never`, the push is suppressed so recurring background runs do not spam the user.
 */
export function shouldSuppressScheduledTaskCompletionPush(): boolean {
    return completionPushPolicy !== null && completionPushPolicy !== 'always';
}

/**
 * Metadata fields to merge into session metadata for a scheduled task run: the env bootstrap for a
 * newly created session, or the follow-up run's bootstrap when a reuse session takes a new run.
 */
export function getScheduledTaskInitialMetadata(
    bootstrap: ScheduledTaskBootstrap | null = readScheduledTaskBootstrap(),
): {
    scheduledTask?: SessionScheduledTaskMetadata;
    externalContext?: ScheduledTaskExternalContext;
    sessionIcon?: string;
} {
    if (!bootstrap) return {};
    return {
        scheduledTask: {
            taskId: bootstrap.taskId,
            runId: bootstrap.runId,
            ...(bootstrap.title ? { taskTitle: bootstrap.title } : {}),
            ...(bootstrap.permissionMode ? { permissionMode: bootstrap.permissionMode } : {}),
            ...(bootstrap.modelMode ? { modelMode: bootstrap.modelMode } : {}),
        },
        ...(bootstrap.externalContext ? { externalContext: bootstrap.externalContext } : {}),
        ...(bootstrap.sessionIcon ? { sessionIcon: bootstrap.sessionIcon } : {}),
    };
}
