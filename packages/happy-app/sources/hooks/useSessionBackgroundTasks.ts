import * as React from 'react';
import { useAuth } from '@/auth/AuthContext';
import type { BackgroundTaskItem } from '@/components/BackgroundTasksPanel';
import { useMachineNameMap } from '@/hooks/useMachineNameMap';
import {
    cancelOrchestratorRun,
    getOrchestratorRun,
    type OrchestratorRunDetail,
} from '@/sync/apiOrchestrator';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { buildActivitySignature, mapOrchestratorRunToBackgroundTask } from './backgroundTasksUtils';

export type UseSessionBackgroundTasksResult = {
    tasks: BackgroundTaskItem[];
    cancelTask: (runId: string) => Promise<void>;
};

export function useSessionBackgroundTasks(sessionId: string): UseSessionBackgroundTasksResult {
    const auth = useAuth();
    const machineNameMap = useMachineNameMap();
    const activity = storage((state) => state.orchestratorActivity[sessionId]);
    const activitySignature = React.useMemo(() => buildActivitySignature(activity), [activity]);
    const activeRunIds = React.useMemo(
        () => (activity ? Object.keys(activity).sort() : []),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [activitySignature],
    );

    const [runsById, setRunsById] = React.useState<Record<string, OrchestratorRunDetail>>({});

    React.useEffect(() => {
        setRunsById({});
    }, [sessionId]);

    React.useEffect(() => {
        const credentials = auth.credentials;
        if (!credentials || activeRunIds.length === 0) {
            setRunsById({});
            return;
        }

        let cancelled = false;
        const runIdsSnapshot = [...activeRunIds];

        void Promise.all(
            runIdsSnapshot.map(async (runId) => {
                try {
                    const detail = await getOrchestratorRun(credentials, sync.encryption, runId, {
                        includeTasks: true,
                        includeExecutions: true,
                    });
                    return [runId, detail] as const;
                } catch {
                    return null;
                }
            }),
        ).then((results) => {
            if (cancelled) return;
            const next: Record<string, OrchestratorRunDetail> = {};
            for (const entry of results) {
                if (entry) {
                    next[entry[0]] = entry[1];
                }
            }
            setRunsById(next);
        });

        return () => {
            cancelled = true;
        };
    }, [auth.credentials, activitySignature, activeRunIds]);

    const fallbackMachineName = t('backgroundTasks.remoteMachine');
    const tasks = React.useMemo(() => {
        const mapped: BackgroundTaskItem[] = [];
        for (const runId of activeRunIds) {
            const detail = runsById[runId];
            if (!detail) continue;
            const item = mapOrchestratorRunToBackgroundTask(detail, machineNameMap, fallbackMachineName);
            if (item) {
                mapped.push(item);
            }
        }
        mapped.sort((a, b) => a.startedAt - b.startedAt);
        return mapped;
    }, [activeRunIds, runsById, machineNameMap, fallbackMachineName]);

    const cancelTask = React.useCallback(async (runId: string) => {
        const credentials = auth.credentials;
        if (!credentials) return;
        await cancelOrchestratorRun(credentials, runId);
        setRunsById((prev) => {
            if (!(runId in prev)) return prev;
            const next = { ...prev };
            delete next[runId];
            return next;
        });
    }, [auth.credentials]);

    return {
        tasks,
        cancelTask,
    };
}
