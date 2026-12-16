import * as React from 'react';
import { storage, useSetting } from '@/sync/storage';
import { sortMachines } from '@/utils/machineOrder';
import type { Session } from '@/sync/storageTypes';
import { getCustomProjectDisplayName } from '@/utils/projectDisplayName';
import {
    buildSessionProjectLabels,
    sessionProjectLabelKey,
    type SessionProjectEntry,
    type SessionProjectLabel,
} from '@/utils/sessionProjectLabels';
import { formatPathRelativeToHome, getSessionSubtitle } from '@/utils/sessionUtils';
import { t } from '@/text';

// How a list names its sessions' projects: see `buildSessionProjectLabels`.
export { resolveProjectLabelPath, type SessionProjectLabel } from '@/utils/sessionProjectLabels';

export type SessionProjectLabeler = (session: Session) => SessionProjectLabel;

/** Labels for the projects of these sessions, the list they're shown in. */
export function useSessionProjectLabels(sessions: readonly Session[], { byMachine = false }: { byMachine?: boolean } = {}): SessionProjectLabeler {
    // Sessions change with every message, their projects hardly ever: work on these only when the
    // projects do, so the labeler — and the rows using it — stay the same in between.
    const projectsKey = Array.from(new Set(sessions.flatMap(session => session.metadata
        ? [`${session.metadata.path}\0${session.metadata.homeDir ?? ''}\0${session.metadata.machineId ?? ''}\0${session.metadata.worktreeBasePath ?? ''}`]
        : []))).sort().join('\n');
    // Only the machines' names, not the machines: every session row runs this hook, and the machine
    // objects change on each heartbeat, which re-rendered all of the rows.
    const machineNamesKey = storage((state) => state.isDataReady
        ? sortMachines(Object.values(state.machines).filter((machine) => machine.active), state.settings.machineOrder)
            .map(machine => `${machine.id}\0${machine.metadata?.displayName || machine.metadata?.host || machine.id}`)
            .join('\n')
        : '');
    // Only these projects' custom names, not the project settings: editing a project's other
    // settings leaves the labeler be, renaming one relabels the list at once.
    const projectSettings = useSetting('projectSettings');
    const customNamesKey = React.useMemo(() => {
        const lines: string[] = [];
        for (const line of projectsKey ? projectsKey.split('\n') : []) {
            const [path, homeDir, machineId, worktreeBasePath] = line.split('\0');
            const name = getCustomProjectDisplayName(projectSettings, machineId, path, {
                worktreeBasePath: worktreeBasePath || undefined,
                homeDir: homeDir || undefined,
            });
            lines.push(name ?? '');
        }
        return lines.join('\n');
    }, [projectsKey, projectSettings]);

    return React.useMemo(() => {
        const customNames = customNamesKey.split('\n');
        const entries: SessionProjectEntry[] = (projectsKey ? projectsKey.split('\n') : []).map((line, index) => {
            const [path, homeDir, machineId] = line.split('\0');
            return {
                path,
                display: formatPathRelativeToHome(path, homeDir || undefined),
                machineId,
                customName: customNames[index] || undefined,
            };
        });
        const labels = buildSessionProjectLabels(entries, {
            byMachine,
            machineNames: new Map(machineNamesKey.split('\n').map(line => line.split('\0') as [string, string])),
            worktreeTitle: t('sessionInfo.worktree.title'),
        });
        return (session: Session) => labels.get(sessionProjectLabelKey(session.metadata?.path ?? '', session.metadata?.machineId, byMachine))
            ?? { name: getSessionSubtitle(session) };
    }, [projectsKey, machineNamesKey, customNamesKey, byMachine]);
}

/** The labeler of the list a row is in; one alone names a project by itself. */
export const SessionProjectLabelsContext = React.createContext<SessionProjectLabeler | null>(null);

/** The project of one session row, labelled among the sessions of its list. */
export function useSessionProjectLabel(session: Session): SessionProjectLabel {
    const listLabeler = React.useContext(SessionProjectLabelsContext);
    const ownLabeler = useSessionProjectLabels(listLabeler ? [] : [session]);
    return (listLabeler ?? ownLabeler)(session);
}
