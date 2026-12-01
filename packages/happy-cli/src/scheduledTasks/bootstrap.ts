import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { configuration } from '@/configuration';
import type {
    ScheduledTaskEnvelope,
    ScheduledTaskExternalContext,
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
    hideFromMainList?: boolean;
    externalContext?: ScheduledTaskExternalContext;
    sessionIcon?: string;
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

/**
 * Metadata fields to merge into newly created session metadata when launched by a scheduled task.
 */
export function getScheduledTaskInitialMetadata(): {
    scheduledTask?: SessionScheduledTaskMetadata;
    externalContext?: ScheduledTaskExternalContext;
    sessionIcon?: string;
} {
    const bootstrap = readScheduledTaskBootstrap();
    if (!bootstrap) return {};
    return {
        scheduledTask: {
            taskId: bootstrap.taskId,
            runId: bootstrap.runId,
            ...(bootstrap.title ? { taskTitle: bootstrap.title } : {}),
            ...(bootstrap.hideFromMainList !== undefined ? { hideFromMainList: bootstrap.hideFromMainList } : {}),
        },
        ...(bootstrap.externalContext ? { externalContext: bootstrap.externalContext } : {}),
        ...(bootstrap.sessionIcon ? { sessionIcon: bootstrap.sessionIcon } : {}),
    };
}
