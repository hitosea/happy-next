import { projectLabels } from './projectLabels';

/**
 * How session lists name a session's project: its name — the custom name the user gave it in Project
 * Settings, else its directory name (a worktree's, its repository's) — with a detail beside it: the
 * worktree, and for projects whose final name another one in the same list has, what tells them
 * apart: their machine if each is on another one, else where they are. Only the list's own sessions
 * count, so a name grows a detail only next to the one it could be mistaken for, and renaming one of
 * two same-named projects drops the detail from both.
 *
 * By machine (the phone's "All machines" view), each project on each machine is one of its own and
 * always names its machine; where it is then tells apart only same-named projects on one machine.
 */

export type SessionProjectLabel = {
    name: string;
    detail?: string;
};

/** One session's project as a list sees it. */
export type SessionProjectEntry = {
    path: string;
    /** The path as displayed, relative to the machine's home directory (`~/…`); the path when absent. */
    display?: string;
    machineId?: string;
    /** The project's custom name on this machine, if the user gave it one. */
    customName?: string;
};

export type SessionProjectLabelOptions = {
    byMachine?: boolean;
    /** Machine names by ID; machines missing go by their ID. */
    machineNames?: ReadonlyMap<string, string>;
    /** The word before a worktree's name in the detail (`Worktree`). */
    worktreeTitle: string;
};

/**
 * When a session's directory is the user's home directory (`display === '~'`), pass the
 * normalized real path (e.g. `/home/coder` -> `coder`) to `projectLabels` so session lists show
 * the home directory / user name instead of a bare `~`, while still disambiguating name clashes.
 */
export function resolveProjectLabelPath(path: string, display: string): string {
    if (display !== '~') return display;
    const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
    const lastSegment = normalized.split('/').filter(Boolean).at(-1);
    return lastSegment ? normalized : display;
}

/** The key of a session's label in `buildSessionProjectLabels`: its path, by machine with its machine. */
export function sessionProjectLabelKey(path: string, machineId: string | undefined, byMachine: boolean): string {
    return byMachine ? `${path}\0${machineId ?? ''}` : path;
}

type ListedProject = {
    labelPath: string;
    machineIds: Set<string>;
};

/** Labels for the projects of the sessions of one list, keyed by `sessionProjectLabelKey`. */
export function buildSessionProjectLabels(
    entries: readonly SessionProjectEntry[],
    { byMachine = false, machineNames = new Map(), worktreeTitle }: SessionProjectLabelOptions,
): Map<string, SessionProjectLabel> {
    const customNames = new Map<string, string>();
    const projects = new Map<string, ListedProject>();
    for (const { path, display, machineId, customName } of entries) {
        const project = projects.get(path) ?? {
            labelPath: resolveProjectLabelPath(path, display ?? path),
            machineIds: new Set(),
        };
        if (machineId) project.machineIds.add(machineId);
        projects.set(path, project);
        if (customName) customNames.set(`${path}\0${machineId ?? ''}`, customName);
    }
    const machineName = (machineId: string) => machineNames.get(machineId) ?? machineId;
    const worktreeDetail = (worktree: string | undefined) => worktree && `${worktreeTitle} ${worktree}`;

    const labels = new Map<string, SessionProjectLabel>();
    if (byMachine) {
        const inputsByMachine = new Map<string, { key: string; path: string; name?: string }[]>();
        for (const [path, project] of projects) {
            for (const machineId of project.machineIds.size ? project.machineIds : ['']) {
                inputsByMachine.set(machineId, [...(inputsByMachine.get(machineId) ?? []), {
                    key: path,
                    path: project.labelPath,
                    name: customNames.get(`${path}\0${machineId}`),
                }]);
            }
        }
        const labelsOnMachine = new Map(Array.from(inputsByMachine, ([machineId, inputs]) => [machineId, projectLabels(inputs)]));
        for (const [path, project] of projects) {
            for (const machineId of project.machineIds.size ? project.machineIds : ['']) {
                const label = labelsOnMachine.get(machineId)!.get(path)!;
                const detail = [
                    worktreeDetail(label.worktree),
                    label.parent,
                    machineId && machineName(machineId),
                ].filter(Boolean).join(' · ');
                labels.set(`${path}\0${machineId}`, { name: label.name, detail: detail || undefined });
            }
        }
    } else {
        // A project on several machines goes by the first of their names for it.
        const customNameOf = (path: string, project: ListedProject) => Array.from(project.machineIds).sort()
            .map(machineId => customNames.get(`${path}\0${machineId}`))
            .find(Boolean);
        const byPath = projectLabels(Array.from(projects, ([path, project]) => ({
            key: path,
            path: project.labelPath,
            name: customNameOf(path, project),
        })));
        // Paths that read the same and are called the same, in home directories of other machines.
        const sameLooking = new Map<string, number>();
        const lookOf = (path: string, project: ListedProject) => {
            const label = byPath.get(path)!;
            return `${project.labelPath}\0${label.name}\0${label.worktree ?? ''}`;
        };
        for (const [path, project] of projects) {
            sameLooking.set(lookOf(path, project), (sameLooking.get(lookOf(path, project)) ?? 0) + 1);
        }
        // Projects with the same name each on a machine of its own are told apart by their machine,
        // which says more than where on it they are.
        const clashes = new Map<string, string[][]>();
        for (const path of projects.keys()) {
            const label = byPath.get(path)!;
            if (!label.parent) continue;
            const key = `${label.name}\0${label.worktree ?? ''}`;
            clashes.set(key, [...(clashes.get(key) ?? []), Array.from(projects.get(path)!.machineIds)]);
        }
        const ownMachines = new Set(Array.from(clashes).flatMap(([key, machineIds]) => {
            const ids = machineIds.map(ids => ids.length === 1 ? ids[0] : null);
            return ids.every(Boolean) && new Set(ids).size === ids.length ? [key] : [];
        }));
        for (const [path, project] of projects) {
            const label = byPath.get(path)!;
            const machines = Array.from(project.machineIds, machineName).join(', ');
            const ownMachine = ownMachines.has(`${label.name}\0${label.worktree ?? ''}`);
            const detail = [
                worktreeDetail(label.worktree),
                ownMachine ? machines : label.parent,
                !ownMachine && sameLooking.get(lookOf(path, project))! > 1 && machines,
            ].filter(Boolean).join(' · ');
            labels.set(path, { name: label.name, detail: detail || undefined });
        }
    }
    return labels;
}
