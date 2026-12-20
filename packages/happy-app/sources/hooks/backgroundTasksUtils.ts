import type {
    BackgroundTaskItem,
    BackgroundTaskKind,
    BackgroundTaskMachine,
    BackgroundTaskMachineStatus,
} from '@/components/BackgroundTasksPanel';
import type { OrchestratorRunDetail, OrchestratorTaskRecord } from '@/sync/apiOrchestrator';

function getShortMachineName(machineId: string, machineNameMap: ReadonlyMap<string, string>): string {
    return machineNameMap.get(machineId)?.trim() || machineId;
}

const ACTIVE_RUN_STATUSES = new Set(['queued', 'running', 'canceling']);
const BACKGROUND_TASK_PROVIDERS = new Set(['shell', 'transfer']);

function mapMachineStatus(status: string): BackgroundTaskMachineStatus {
    if (status === 'completed') return 'completed';
    if (status === 'failed' || status === 'cancelled' || status === 'dependency_failed' || status === 'timeout') {
        return 'failed';
    }
    if (status === 'queued') return 'queued';
    return 'running';
}

function formatTransferCommand(
    prompt: string | null | undefined,
    machineNameMap: ReadonlyMap<string, string>,
): string | null {
    if (!prompt) return null;
    try {
        const parsed = JSON.parse(prompt) as {
            sourceMachineId?: string;
            sourcePath?: string;
            targetPath?: string;
        };
        if (typeof parsed?.sourcePath === 'string' && typeof parsed?.targetPath === 'string') {
            const sourceName = parsed.sourceMachineId
                ? getShortMachineName(parsed.sourceMachineId, machineNameMap)
                : '';
            return sourceName
                ? `${sourceName}:${parsed.sourcePath} → ${parsed.targetPath}`
                : `${parsed.sourcePath} → ${parsed.targetPath}`;
        }
    } catch {
        // Fallback to raw prompt below
    }
    return prompt;
}

function extractLatestOutput(
    tasks: OrchestratorTaskRecord[],
    machineNameMap: ReadonlyMap<string, string>,
): string | null {
    const snippets: string[] = [];
    for (const task of tasks) {
        const latestExec = task.executions?.[task.executions.length - 1];
        const raw = (
            latestExec?.outputText
            ?? task.outputText
            ?? latestExec?.stderrText
            ?? task.stderrText
            ?? latestExec?.errorMessage
            ?? task.errorMessage
            ?? ''
        ).trim();
        if (!raw) continue;

        const lines = raw.split(/\r?\n/).slice(-6).join('\n');
        if (tasks.length > 1 && latestExec?.machineId) {
            const name = getShortMachineName(latestExec.machineId, machineNameMap);
            snippets.push(`[${name}]\n${lines}`);
        } else {
            snippets.push(lines);
        }
    }
    if (snippets.length === 0) return null;
    return snippets.join('\n\n');
}

function resolveStartedAt(run: OrchestratorRunDetail, tasks: OrchestratorTaskRecord[]): number {
    const timestamps: number[] = [];
    for (const task of tasks) {
        for (const exec of task.executions ?? []) {
            if (exec.startedAt) {
                const ts = Date.parse(exec.startedAt);
                if (!Number.isNaN(ts)) timestamps.push(ts);
            }
        }
    }
    if (timestamps.length > 0) {
        return Math.min(...timestamps);
    }
    const createdTs = Date.parse(run.createdAt);
    return Number.isNaN(createdTs) ? Date.now() : createdTs;
}

/**
 * Converts an active shell/transfer orchestrator run into a BackgroundTaskItem for the session bar.
 * Returns null for terminal runs or non-background (e.g. AI subsession) runs.
 */
export function mapOrchestratorRunToBackgroundTask(
    run: OrchestratorRunDetail,
    machineNameMap: ReadonlyMap<string, string>,
    fallbackMachineName = 'Remote machine',
): BackgroundTaskItem | null {
    if (!ACTIVE_RUN_STATUSES.has(run.status)) {
        return null;
    }

    const tasks = run.tasks ?? [];
    const bgTasks = tasks.filter((task) => BACKGROUND_TASK_PROVIDERS.has(task.provider));
    const providers = run.providers ?? [];
    const hasBgProvider = bgTasks.length > 0 || providers.some((provider) => BACKGROUND_TASK_PROVIDERS.has(provider));
    if (!hasBgProvider) {
        return null;
    }

    const relevantTasks = bgTasks.length > 0 ? bgTasks : tasks;
    const isTransfer = relevantTasks.some((task) => task.provider === 'transfer')
        || providers.includes('transfer');
    const kind: BackgroundTaskKind = isTransfer ? 'transfer' : 'exec';

    const firstTask = relevantTasks[0];
    const command = kind === 'transfer'
        ? (formatTransferCommand(firstTask?.prompt, machineNameMap) ?? run.title)
        : (firstTask?.prompt?.trim() || run.title);

    const machines: BackgroundTaskMachine[] = [];
    const seenMachineIds = new Set<string>();
    for (const task of relevantTasks) {
        const latestExec = task.executions?.[task.executions.length - 1];
        const machineId = latestExec?.machineId ?? task.taskId;
        if (seenMachineIds.has(machineId)) continue;
        seenMachineIds.add(machineId);
        const name = latestExec?.machineId
            ? getShortMachineName(latestExec.machineId, machineNameMap)
            : (task.title || fallbackMachineName);
        machines.push({
            machineId,
            name,
            status: mapMachineStatus(latestExec?.status ?? task.status),
        });
    }

    if (machines.length === 0 && run.machines && run.machines.length > 0) {
        for (const machineId of run.machines) {
            machines.push({
                machineId,
                name: getShortMachineName(machineId, machineNameMap),
                status: 'running',
            });
        }
    }

    const cleanedTitle = run.title.trim().replace(/^\$\s+/, '') || command;

    return {
        runId: run.runId,
        kind,
        title: cleanedTitle,
        command,
        cwd: firstTask?.workingDirectory ?? null,
        startedAt: resolveStartedAt(run, relevantTasks),
        machines,
        latestOutput: extractLatestOutput(relevantTasks, machineNameMap),
    };
}

export function buildActivitySignature(activity: Record<string, string[]> | undefined): string {
    if (!activity) return '';
    const entries = Object.entries(activity);
    if (entries.length === 0) return '';
    return entries
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([runId, taskIds]) => `${runId}:${[...taskIds].sort().join(',')}`)
        .join('|');
}
