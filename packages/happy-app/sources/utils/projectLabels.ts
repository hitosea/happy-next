export type ProjectLabel = {
    /**
     * The project's name: its custom name when the user gave it one, else its directory name — for
     * a worktree, the repository's.
     */
    name: string;
    /** The worktree's name, for a path in a repository's `.dev/worktree/`. */
    worktree?: string;
    /**
     * Where the project is, only where other projects have the same name: as many of the last
     * directories of its parent directory as it takes to tell them apart (`…/wwwroot`), or all of
     * it. For a project renamed away from its directory name, of its own directory instead, which
     * its name no longer shows.
     */
    parent?: string;
};

/** A project path to name, optionally under a key of its own and with its custom name. */
export type ProjectLabelInput = {
    /** Paths as displayed (`~/…`). */
    path: string;
    /** What the label is keyed by; the path when absent. */
    key?: string;
    /** The user's name for the project, which, set, replaces its directory name. */
    name?: string;
};

/** A path in a repository's `.dev/worktree/`: the repository's path, then the worktree's name. */
export const WORKTREE_PATH_PATTERN = /^(.*)\/\.dev\/worktree\/(.+)$/;

// Names for project paths: the custom name or else the directory name, with where the project is
// added for the projects that share their final name — so renaming one of two same-named projects
// drops the detail from both, and two projects renamed alike gain one. Takes paths as displayed
// (`~/…`), keyed by them unless given keys of their own.
export function projectLabels(inputs: readonly (string | ProjectLabelInput)[]): Map<string, ProjectLabel> {
    const unique = new Map<string, ProjectLabelInput>();
    for (const input of inputs) {
        const entry = typeof input === 'string' ? { path: input } : input;
        const key = entry.key ?? entry.path;
        if (!unique.has(key)) unique.set(key, entry);
    }

    const parsed = Array.from(unique, ([key, { path, name }]) => {
        const worktree = path.match(WORKTREE_PATH_PATTERN);
        const project = worktree ? worktree[1] || '/' : path;
        const parts = project.split('/').filter(Boolean);
        const slash = project.lastIndexOf('/');
        const directoryName = parts.at(-1) ?? project;
        const customName = name?.trim() && name.trim() !== directoryName ? name.trim() : undefined;
        // The home directory and the root have no parent.
        const parent = parts.length > 1 || project.startsWith('/') && parts.length === 1
            ? project.slice(0, slash) || '/'
            : undefined;
        return {
            key,
            project,
            label: { name: customName ?? directoryName, worktree: worktree?.[2] } as ProjectLabel,
            // A renamed project is told apart by its directory, which its name no longer shows.
            locator: customName ? project : parent,
        };
    });

    const clashes = new Map<string, typeof parsed>();
    for (const entry of parsed) {
        const key = `${entry.label.name}\0${entry.label.worktree ?? ''}`;
        clashes.set(key, [...(clashes.get(key) ?? []), entry]);
    }
    for (const clashing of clashes.values()) {
        if (new Set(clashing.map(entry => entry.project)).size < 2) continue;
        const locators = shortestDistinct(clashing.flatMap(entry => entry.locator ?? []));
        for (const entry of clashing) {
            if (entry.locator) entry.label.parent = locators.get(entry.locator);
        }
    }

    return new Map(parsed.map(entry => [entry.key, entry.label]));
}

// The last directories of each path, as many as tell it apart from the others: `…/b/c`, or the path
// whole once it takes all of them (or all but a `~`, which is no longer than the `…`).
function shortestDistinct(paths: readonly string[]): Map<string, string> {
    const unique = Array.from(new Set(paths));
    const segments = new Map(unique.map(path => [path, path.split('/').filter(Boolean)]));
    const depths = new Map(unique.map(path => [path, 1]));
    // Paths clash on the directories shown, however they're written: `~/wwwroot` and `…/wwwroot` do.
    const shown = (path: string) => segments.get(path)!.slice(-depths.get(path)!).join('/');
    const labelOf = (path: string) => {
        const parts = segments.get(path)!;
        const depth = depths.get(path)!;
        const whole = depth >= parts.length || depth === parts.length - 1 && parts[0] === '~';
        return whole ? path : `…/${shown(path)}`;
    };

    for (;;) {
        const byShown = new Map<string, string[]>();
        for (const path of unique) {
            byShown.set(shown(path), [...(byShown.get(shown(path)) ?? []), path]);
        }
        let deepened = false;
        for (const clashing of byShown.values()) {
            if (clashing.length < 2) continue;
            for (const path of clashing) {
                if (depths.get(path)! < segments.get(path)!.length) {
                    depths.set(path, depths.get(path)! + 1);
                    deepened = true;
                }
            }
        }
        if (!deepened) break;
    }

    return new Map(unique.map(path => [path, labelOf(path)]));
}
