import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { Text } from '@/components/StyledText';
import { CommandView } from '@/components/CommandView';
import { OrchestratorStatusBadge } from '@/components/orchestrator/OrchestratorStatusBadge';
import { resolveMachineName } from '@/components/orchestrator/display';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import { getOrchestratorRun, pendOrchestratorRun } from '@/sync/apiOrchestrator';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { mergeOrchestratorRunDetailIntoExecResult, type OrchestratorExecResult } from './orchestratorExecResult';

const RUNNING_STATUSES = new Set(['queued', 'dispatching', 'running']);

/**
 * What an `orchestrator_exec` call returned: the command's output on each machine, as far as it had got.
 * For non-terminal runs (e.g. `--wait-ms 0` snapshots whose initial status is `queued`), subscribes to
 * live run updates via `getOrchestratorRun` + `pendOrchestratorRun` so status and final output stay current.
 */
export function OrchestratorExecOutput({ command, result }: { command: string; result: OrchestratorExecResult; }) {
    const { credentials } = useAuth();
    const machineNameMap = useMachineNameMap();
    const [liveState, setLiveState] = React.useState<{
        runId: string;
        result: OrchestratorExecResult;
    } | null>(null);

    const activeResult = liveState?.runId === result.runId ? liveState.result : result;
    const hasLiveUpdate = liveState?.runId === result.runId;
    const initialResultRef = React.useRef(result);
    initialResultRef.current = result;

    React.useEffect(() => {
        if (result.terminal || !credentials) {
            return;
        }

        const runId = result.runId;
        let cancelled = false;
        let activeController: AbortController | null = null;

        const fetchLatest = async (): Promise<OrchestratorExecResult | null> => {
            try {
                const detail = await getOrchestratorRun(credentials, sync.encryption, runId, {
                    includeTasks: true,
                    includeExecutions: true,
                });
                if (cancelled) return null;
                const merged = mergeOrchestratorRunDetailIntoExecResult(initialResultRef.current, detail);
                setLiveState({ runId, result: merged });
                return merged;
            } catch {
                return null;
            }
        };

        const runLoop = async () => {
            const first = await fetchLatest();
            if (cancelled || first?.terminal) {
                return;
            }

            let cursor: string | undefined;
            while (!cancelled) {
                try {
                    const controller = new AbortController();
                    activeController = controller;
                    const pend = await pendOrchestratorRun(credentials, sync.encryption, runId, {
                        cursor,
                        waitFor: 'change',
                        timeoutMs: 25_000,
                        include: 'all_tasks',
                    }, { signal: controller.signal });
                    activeController = null;
                    if (cancelled) break;

                    cursor = pend.cursor;
                    if (pend.changed || pend.terminal) {
                        const updated = await fetchLatest();
                        if (cancelled || updated?.terminal) break;
                    }
                    if (pend.terminal) break;
                } catch (error) {
                    activeController = null;
                    if (cancelled) break;
                    if (error instanceof Error && error.name === 'AbortError') break;
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
            }
        };

        void runLoop();

        return () => {
            cancelled = true;
            activeController?.abort();
        };
    }, [credentials, result.runId, result.terminal]);

    return (
        <View style={styles.container}>
            {activeResult.tasks.map((task) => {
                // Initial `--wait-ms 0` snapshots capture `queued` before the worker picks up the task
                // milliseconds later; show `running` until the live run status arrives so it doesn't
                // flash a stale "排队中" badge.
                const displayStatus = !hasLiveUpdate && !activeResult.terminal && task.status === 'queued'
                    ? 'running'
                    : task.status;
                return (
                    <View key={task.taskId} style={styles.task}>
                        <View style={styles.header}>
                            <Text style={styles.machine} numberOfLines={1}>{resolveMachineName(task.machineId, machineNameMap)}</Text>
                            <OrchestratorStatusBadge status={displayStatus} />
                        </View>
                        <CommandView
                            command={command}
                            stdout={task.stdout}
                            stderr={task.stderr}
                            error={task.errorMessage}
                            hideEmptyOutput={RUNNING_STATUSES.has(displayStatus)}
                            fullWidth
                        />
                    </View>
                );
            })}
            {!activeResult.terminal && <Text style={styles.hint}>{t('settings.orchestratorExecStillRunning')}</Text>}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    container: {
        gap: 12,
    },
    task: {
        gap: 6,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8,
    },
    machine: {
        flex: 1,
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
    },
    hint: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
}));
