import * as React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { storage, useLocalSettingMutable, useSetting } from '@/sync/storage';
import { Machine, Session } from '@/sync/storageTypes';
import { t } from '@/text';
import { compareSessionsByLastMessage } from '@/utils/sessionLastMessageAt';
import { applyMachineOrder } from '@/utils/machineOrder';
import { getMachineDisplayName } from '@/components/sessionListScope';
import { subtreeContainsSession } from '@/components/subsessionTree';
import { SessionProjectLabel, useSessionProjectLabels } from './useSessionProjectLabel';

export type SessionProjectMachineGroup = {
    machine: Machine | null;
    machineName: string;
    sessions: Session[];
};

export type SessionProjectGroup = {
    path: string;
    collapseKey: string;
    label: SessionProjectLabel;
    machines: Map<string, SessionProjectMachineGroup>;
    sessions: Session[];
};

// A project on a single machine folds on its own: the same path on another machine is another
// project. One that spans machines (the phone's merged list) folds by its path alone. Its
// disconnected sessions sit in a block of their own, which folds apart from the live one.
export function getSessionProjectCollapseKey(projectPath: string, machineId?: string, disconnected = false): string {
    const path = `path:${encodeURIComponent(projectPath)}`;
    const key = machineId ? `machine:${encodeURIComponent(machineId)}:${path}` : path;
    return disconnected ? `disconnected:${key}` : key;
}

// Single-machine views sort by project name -> path; phone's "All machines" (byMachine) sorts
// by machine order first (matching desktop's buildSessionMachineGroups), then project name -> path.
export function sortSessionProjectGroups(
    groups: readonly SessionProjectGroup[],
    { byMachine = false, machineOrder = [], unknownMachineKey }: {
        byMachine?: boolean;
        machineOrder?: readonly string[];
        unknownMachineKey?: string;
    } = {},
): SessionProjectGroup[] {
    const machineIdOf = (group: SessionProjectGroup) => group.machines.keys().next().value ?? '';
    const machineNameOf = (group: SessionProjectGroup) => group.machines.values().next().value?.machineName ?? '';
    const byProject = (a: SessionProjectGroup, b: SessionProjectGroup) =>
        a.label.name.localeCompare(b.label.name, undefined, { sensitivity: 'base' })
        || a.path.localeCompare(b.path);

    if (!byMachine) {
        return [...groups].sort((a, b) => byProject(a, b) || machineNameOf(a).localeCompare(machineNameOf(b)));
    }

    const isUnknown = (group: SessionProjectGroup) => {
        const id = machineIdOf(group);
        return !id || (unknownMachineKey !== undefined && id === unknownMachineKey);
    };
    const known = groups.filter((group) => !isUnknown(group)).sort((a, b) =>
        machineNameOf(a).localeCompare(machineNameOf(b))
        || machineIdOf(a).localeCompare(machineIdOf(b))
        || byProject(a, b));
    const unknown = groups.filter(isUnknown).sort(byProject);

    return [...applyMachineOrder(known, machineIdOf, machineOrder), ...unknown];
}

// By machine (the phone's "All machines" view), the same path on two machines is two projects.
export function useSessionProjectGroups(
    sessions: Session[],
    { byMachine = false, disconnected = false }: { byMachine?: boolean; disconnected?: boolean } = {},
): SessionProjectGroup[] {
    const allMachines = storage(useShallow((state) => state.machines));
    const [machineNameCache] = useLocalSettingMutable('machineNameCache');
    const machineOrder = useSetting('machineOrder');
    const projectLabel = useSessionProjectLabels(sessions, { byMachine });

    return React.useMemo(() => {
        const groups = new Map<string, SessionProjectGroup>();
        const unknownText = t('status.unknown');

        for (const session of sessions) {
            const projectPath = session.metadata?.path || '';
            const rawMachineId = session.metadata?.machineId;
            const machineId = rawMachineId || unknownText;
            const syncedMachine = rawMachineId ? allMachines[rawMachineId] : undefined;
            const machine = syncedMachine?.active ? syncedMachine : null;
            const machineName = rawMachineId
                ? getMachineDisplayName(syncedMachine, rawMachineId, machineNameCache)
                : `<${unknownText}>`;

            const groupKey = byMachine ? `${projectPath}\0${machineId}` : projectPath;
            let projectGroup = groups.get(groupKey);
            if (!projectGroup) {
                projectGroup = {
                    path: projectPath,
                    collapseKey: getSessionProjectCollapseKey(projectPath, undefined, disconnected),
                    label: projectLabel(session),
                    machines: new Map(),
                    sessions: [],
                };
                groups.set(groupKey, projectGroup);
            }

            let machineGroup = projectGroup.machines.get(machineId);
            if (!machineGroup) {
                machineGroup = { machine, machineName, sessions: [] };
                projectGroup.machines.set(machineId, machineGroup);
            }

            machineGroup.sessions.push(session);
            projectGroup.sessions.push(session);
        }

        for (const projectGroup of groups.values()) {
            const machineIds = Array.from(projectGroup.machines.keys());
            if (machineIds.length === 1 && machineIds[0] !== unknownText) {
                projectGroup.collapseKey = getSessionProjectCollapseKey(projectGroup.path, machineIds[0], disconnected);
            }
            for (const machineGroup of projectGroup.machines.values()) {
                machineGroup.sessions.sort(compareSessionsByLastMessage);
            }
            projectGroup.sessions.sort(compareSessionsByLastMessage);
        }

        return sortSessionProjectGroups(Array.from(groups.values()), {
            byMachine,
            machineOrder,
            unknownMachineKey: unknownText,
        });
    }, [sessions, allMachines, machineNameCache, machineOrder, projectLabel, byMachine, disconnected]);
}

export function useCollapsedSessionProjectGroups(
    projectGroups: SessionProjectGroup[],
    selectedSessionId?: string,
    subsessionChildrenByParentId?: ReadonlyMap<string, Session[]>,
) {
    const [collapsedGroups, setCollapsedGroups] = useLocalSettingMutable('collapsedSessionProjectGroups');
    const selectedGroupPath = React.useMemo(() => {
        if (!selectedSessionId) return null;
        return projectGroups.find(group =>
            group.sessions.some(session =>
                subtreeContainsSession(session.id, selectedSessionId, subsessionChildrenByParentId)
            )
        )?.collapseKey ?? null;
    }, [projectGroups, selectedSessionId, subsessionChildrenByParentId]);
    const lastRevealedSessionIdRef = React.useRef<string | null>(null);

    React.useEffect(() => {
        if (!selectedSessionId || selectedGroupPath === null || lastRevealedSessionIdRef.current === selectedSessionId) {
            return;
        }
        lastRevealedSessionIdRef.current = selectedSessionId;
        if (!collapsedGroups[selectedGroupPath]) return;

        const next = { ...collapsedGroups };
        delete next[selectedGroupPath];
        setCollapsedGroups(next);
    }, [collapsedGroups, selectedGroupPath, selectedSessionId, setCollapsedGroups]);

    const toggleGroup = React.useCallback((collapseKey: string) => {
        const next = { ...collapsedGroups };
        if (next[collapseKey]) delete next[collapseKey];
        else next[collapseKey] = true;
        setCollapsedGroups(next);
    }, [collapsedGroups, setCollapsedGroups]);

    return { collapsedGroups, toggleGroup };
}
