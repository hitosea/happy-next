import {
    normalizeProjectPath,
    PROJECT_DISPLAY_NAME_MAX_LENGTH,
    type ProjectManagedSettingsMap,
} from 'happy-wire';
import { WORKTREE_PATH_PATTERN } from './projectLabels';
import {
    extractProjectName,
    getProjectManagedSettings,
    sanitizeProjectDisplayName,
} from './projectSettings';

/**
 * The one place that says what a project is called.
 *
 * A project is a directory on a machine. It is shown by the custom `displayName` the user gave it in
 * Project Settings (E2E-encrypted `settings.projectSettings`), or else by its directory name. A
 * worktree — a path in a repository's `.dev/worktree/<name>`, or a session with
 * `metadata.worktreeBasePath` — is its repository's project and goes by its repository's name.
 *
 * Lists that show several projects at once should name them through `projectLabels` (pure) or
 * `useSessionProjectLabels` (sessions), which add what tells apart projects of the same final name.
 * A screen about one project can use `useProjectDisplayName` from `@/hooks/useProjectDisplayName`.
 */

export { PROJECT_DISPLAY_NAME_MAX_LENGTH, sanitizeProjectDisplayName };

export interface ProjectDisplayNameInput {
    machineId?: string | null;
    /** The project's (or session's) directory: absolute, or relative to `homeDir` (`~/…`). */
    path: string;
    /** For a worktree session, the repository it was created from. */
    worktreeBasePath?: string | null;
    /** The machine's home directory, to resolve `~` paths. */
    homeDir?: string | null;
    /** `settings.projectSettings`. */
    projectSettings?: ProjectManagedSettingsMap | null;
}

function expandHome(path: string, homeDir?: string | null): string {
    if (!homeDir || (path !== '~' && !path.startsWith('~/'))) return path;
    const home = normalizeProjectPath(homeDir);
    if (!home) return path;
    return path === '~' ? home : normalizeProjectPath(`${home}/${path.slice(2)}`);
}

/**
 * The directory of the project a path belongs to (normalized): for a worktree, its repository —
 * `worktreeBasePath` when known, else the part before `/.dev/worktree/` — and the path itself
 * otherwise.
 */
export function resolveProjectBasePath(path: string, worktreeBasePath?: string | null): string {
    const base = worktreeBasePath ? normalizeProjectPath(worktreeBasePath) : '';
    if (base) return base;
    const normalized = normalizeProjectPath(path);
    const worktree = normalized.match(WORKTREE_PATH_PATTERN);
    return worktree ? worktree[1] || '/' : normalized;
}

/**
 * The directory name a project goes by when it has no custom name: of its repository for a
 * worktree, and of the real directory for the home directory (`~` → `coder`, given `homeDir`).
 */
export function getDefaultProjectName(
    path: string,
    { worktreeBasePath, homeDir }: { worktreeBasePath?: string | null; homeDir?: string | null } = {},
): string {
    const base = expandHome(resolveProjectBasePath(path, worktreeBasePath), homeDir);
    return extractProjectName(base) || base || path;
}

/**
 * The custom name the user gave the project of this path on this machine, if any. A path with no
 * name of its own takes its repository's, so worktrees inherit the main repository's name.
 */
export function getCustomProjectDisplayName(
    projectSettings: ProjectManagedSettingsMap | null | undefined,
    machineId: string | null | undefined,
    path: string | null | undefined,
    { worktreeBasePath, homeDir }: { worktreeBasePath?: string | null; homeDir?: string | null } = {},
): string | undefined {
    if (!projectSettings || !machineId?.trim() || !path?.trim()) return undefined;
    const own = expandHome(normalizeProjectPath(path), homeDir);
    const base = expandHome(resolveProjectBasePath(path, worktreeBasePath), homeDir);
    for (const candidate of own === base ? [own] : [own, base]) {
        const name = sanitizeProjectDisplayName(
            getProjectManagedSettings(projectSettings, machineId, candidate)?.displayName,
        );
        if (name) return name;
    }
    return undefined;
}

/**
 * What a project is called: its custom name, else its (repository's) directory name. Without a
 * machine, only the directory name — custom names belong to a project on a machine.
 */
export function getProjectDisplayName(input: ProjectDisplayNameInput): string {
    return getCustomProjectDisplayName(input.projectSettings, input.machineId, input.path, input)
        ?? getDefaultProjectName(input.path, input);
}
