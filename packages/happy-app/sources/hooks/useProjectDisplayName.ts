import * as React from 'react';
import { useShallow } from 'zustand/react/shallow';
import { hapticsLight } from '@/components/haptics';
import { showToast } from '@/components/Toast';
import { Modal } from '@/modal';
import { storage } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import {
    getCustomProjectDisplayName,
    getDefaultProjectName,
    getProjectDisplayName,
} from '@/utils/projectDisplayName';
import { mergeProjectManagedSettings } from '@/utils/projectSettings';

export type ProjectDisplayNameOptions = {
    /** For a worktree session, the repository it was created from. */
    worktreeBasePath?: string | null;
    /** The machine's home directory, for `~` paths; the machine's own when absent. */
    homeDir?: string | null;
    /** What to show while there is no path. */
    fallback?: string;
};

function useMachineHomeDir(machineId: string | null | undefined, homeDir: string | null | undefined) {
    return storage((state) => homeDir
        ?? (machineId ? state.machines[machineId]?.metadata?.homeDir : undefined)
        ?? null);
}

/**
 * What the project of this path on this machine is called — its custom name, else its directory
 * name — kept up to date as it is renamed. Subscribes to the name alone: a screen re-renders only
 * when it changes, not on every settings or machine update.
 */
export function useProjectDisplayName(
    machineId: string | null | undefined,
    path: string | null | undefined,
    opts: ProjectDisplayNameOptions = {},
): string {
    const homeDir = useMachineHomeDir(machineId, opts.homeDir);
    const worktreeBasePath = opts.worktreeBasePath;
    const fallback = opts.fallback ?? '';
    return storage((state) => path?.trim()
        ? getProjectDisplayName({
            machineId,
            path,
            worktreeBasePath,
            homeDir,
            projectSettings: state.settings.projectSettings,
        })
        : fallback);
}

/** The custom name of the project of this path on this machine, if the user gave it one. */
export function useProjectCustomName(
    machineId: string | null | undefined,
    path: string | null | undefined,
    opts: Omit<ProjectDisplayNameOptions, 'fallback'> = {},
): string | undefined {
    const homeDir = useMachineHomeDir(machineId, opts.homeDir);
    const worktreeBasePath = opts.worktreeBasePath;
    return storage((state) => getCustomProjectDisplayName(
        state.settings.projectSettings,
        machineId,
        path,
        { worktreeBasePath, homeDir },
    ));
}

/**
 * A resolver for screens listing many projects (pickers, settings lists): names any project on any
 * machine, and changes only when a project is renamed.
 */
export function useProjectDisplayNameResolver(): (machineId: string | null | undefined, path: string, opts?: Omit<ProjectDisplayNameOptions, 'fallback'>) => string {
    const projectSettings = storage(useShallow((state) => state.settings.projectSettings));
    return React.useCallback((machineId, path, opts = {}) => getProjectDisplayName({
        machineId,
        path,
        worktreeBasePath: opts.worktreeBasePath,
        homeDir: opts.homeDir ?? (machineId ? storage.getState().machines[machineId]?.metadata?.homeDir : undefined),
        projectSettings,
    }), [projectSettings]);
}

/**
 * Asks for a new name for the project of this path on this machine and saves it to the project's
 * settings. An empty name (or the directory name) restores the directory name.
 */
export async function promptRenameProject(machineId: string, path: string): Promise<void> {
    if (!machineId.trim() || !path.trim()) return;
    const initial = storage.getState().settings.projectSettings;
    const current = getCustomProjectDisplayName(initial, machineId, path) ?? '';
    const directoryName = getDefaultProjectName(path);

    const next = await Modal.prompt(
        t('projectSettings.renameProject'),
        t('projectSettings.renameProjectDescription'),
        {
            defaultValue: current,
            placeholder: directoryName || t('projectSettings.projectNamePlaceholder'),
            cancelText: t('common.cancel'),
            confirmText: t('common.rename'),
        },
    );
    if (next === null) return;

    // The settings may have changed while the prompt was open: merge into the latest ones.
    const latest = storage.getState().settings.projectSettings;
    const nextMap = mergeProjectManagedSettings(latest, machineId, path, {
        displayName: next.trim() || undefined,
    });
    if ((getCustomProjectDisplayName(nextMap, machineId, path) ?? '') === current) return;
    sync.applySettings({ projectSettings: nextMap });
    hapticsLight();
    showToast(next.trim() && next.trim() !== directoryName
        ? t('projectSettings.projectRenamedSuccess')
        : t('projectSettings.projectNameReset'));
}

/** A callback that opens the rename prompt for this project. */
export function useRenameProject(machineId: string | null | undefined, path: string | null | undefined): () => void {
    return React.useCallback(() => {
        if (!machineId || !path) return;
        void promptRenameProject(machineId, path);
    }, [machineId, path]);
}
