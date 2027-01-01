import type { OrchestratorRunDetail, OrchestratorTaskStatus } from '@/sync/apiOrchestrator';
import { parseMcpResult } from './parseMcpResult';

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** One machine's part of an `orchestrator_exec` result. */
export type OrchestratorExecTaskResult = {
    taskId: string;
    machineId: string;
    status: OrchestratorTaskStatus;
    stdout: string | null;
    stderr: string | null;
    errorMessage: string | null;
};

export type OrchestratorExecResult = {
    runId: string;
    /** Whether every machine had finished when the call returned; the run goes on otherwise. */
    terminal: boolean;
    tasks: OrchestratorExecTaskResult[];
};

function asString(value: unknown): string | null {
    return typeof value === 'string' && value.length > 0 ? value : null;
}

export function isOrchestratorExecToolName(toolName: string): boolean {
    return /(^|__)orchestrator_exec$/.test(toolName.replace(/:/g, '__'));
}

/**
 * How far the command an `orchestrator_exec` call ran had got on each machine when the call returned;
 * null for a result of another shape, such as an error.
 */
export function parseOrchestratorExecResult(result: unknown): OrchestratorExecResult | null {
    const parsed = parseMcpResult(result);
    const data = parsed && typeof parsed === 'object' ? (parsed as Record<string, any>).data : null;
    const runId = asString(data?.runId);
    if (!runId || !Array.isArray(data.tasks)) {
        return null;
    }
    return {
        runId,
        terminal: data.terminal === true,
        tasks: data.tasks.flatMap((task: unknown) => {
            const record = task && typeof task === 'object' ? task as Record<string, unknown> : null;
            const taskId = asString(record?.taskId);
            const machineId = asString(record?.machineId);
            const status = asString(record?.status);
            if (!record || !taskId || !machineId || !status) {
                return [];
            }
            return [{
                taskId,
                machineId,
                status: status as OrchestratorTaskStatus,
                stdout: asString(record.stdout),
                stderr: asString(record.stderr),
                errorMessage: asString(record.errorMessage),
            }];
        }),
    };
}

/**
 * Overlays a live `OrchestratorRunDetail` onto an initial `orchestrator_exec` tool-call snapshot
 * so the detail page reflects real-time status (`running` / `completed` / `cancelled`) and output
 * instead of staying frozen on the initial `queued` response from `--wait-ms 0`.
 */
export function mergeOrchestratorRunDetailIntoExecResult(
    initial: OrchestratorExecResult,
    detail: OrchestratorRunDetail,
): OrchestratorExecResult {
    const initialByTaskId = new Map(initial.tasks.map((task) => [task.taskId, task]));
    const detailTasks = detail.tasks ?? [];
    const tasks: OrchestratorExecTaskResult[] = detailTasks.length > 0
        ? detailTasks.map((task) => {
            const latestExec = task.executions?.[task.executions.length - 1];
            const prev = initialByTaskId.get(task.taskId);
            return {
                taskId: task.taskId,
                machineId: latestExec?.machineId ?? prev?.machineId ?? task.taskId,
                status: (latestExec?.status ?? task.status ?? prev?.status ?? 'running') as OrchestratorTaskStatus,
                stdout: asString(latestExec?.outputText) ?? asString(task.outputText) ?? prev?.stdout ?? null,
                stderr: asString(latestExec?.stderrText) ?? asString(task.stderrText) ?? prev?.stderr ?? null,
                errorMessage: asString(latestExec?.errorMessage) ?? asString(task.errorMessage) ?? prev?.errorMessage ?? null,
            };
        })
        : initial.tasks;

    return {
        runId: initial.runId,
        terminal: TERMINAL_RUN_STATUSES.has(detail.status),
        tasks,
    };
}
