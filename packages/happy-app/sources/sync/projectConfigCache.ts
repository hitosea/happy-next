import * as React from 'react';
import { create } from 'zustand';
import {
    normalizeProjectPath,
    normalizeProjectSettingsKey,
    type ProjectConfigInspectResponse,
    type ProjectConfigMutateAction,
} from 'happy-wire';
import {
    machineProjectConfigInspect,
    machineProjectConfigMutate,
    type ProjectConfigMutateResult,
    type ProjectConfigRpcErrorKind,
} from './ops';
import { t } from '@/text';

export interface ProjectConfigCacheEntry {
    snapshot: ProjectConfigInspectResponse | null;
    loading: boolean;
    error: { kind: ProjectConfigRpcErrorKind; message: string } | null;
    updatedAt: number;
}

interface ProjectConfigCacheState {
    entries: Record<string, ProjectConfigCacheEntry>;
    mutatingKeys: Record<string, boolean>;
    setEntry: (key: string, entry: ProjectConfigCacheEntry) => void;
    patchEntry: (key: string, patch: Partial<ProjectConfigCacheEntry>) => void;
    setMutating: (key: string, mutating: boolean) => void;
}

const DEFAULT_ENTRY: ProjectConfigCacheEntry = {
    snapshot: null,
    loading: false,
    error: null,
    updatedAt: 0,
};

export const projectConfigCache = create<ProjectConfigCacheState>()((set) => ({
    entries: {},
    mutatingKeys: {},
    setEntry: (key, entry) =>
        set((state) => ({
            entries: {
                ...state.entries,
                [key]: entry,
            },
        })),
    patchEntry: (key, patch) =>
        set((state) => {
            const prev = state.entries[key] ?? DEFAULT_ENTRY;
            return {
                entries: {
                    ...state.entries,
                    [key]: { ...prev, ...patch },
                },
            };
        }),
    setMutating: (key, mutating) =>
        set((state) => {
            if (Boolean(state.mutatingKeys[key]) === mutating) return state;
            const next = { ...state.mutatingKeys };
            if (mutating) {
                next[key] = true;
            } else {
                delete next[key];
            }
            return { mutatingKeys: next };
        }),
}));

// Sequence counter per canonical key so out-of-order RPC responses never overwrite fresher state
const inspectSeqByKey = new Map<string, number>();

export async function refreshProjectConfigCache(
    machineId: string,
    directory: string,
    machineOnline: boolean,
): Promise<void> {
    const cleanMachineId = machineId.trim();
    const normalizedPath = normalizeProjectPath(directory);
    if (!cleanMachineId || !normalizedPath) return;

    const key = normalizeProjectSettingsKey(cleanMachineId, normalizedPath);
    const seq = (inspectSeqByKey.get(key) ?? 0) + 1;
    inspectSeqByKey.set(key, seq);

    if (!machineOnline) {
        projectConfigCache.getState().patchEntry(key, {
            loading: false,
            error: {
                kind: 'offline',
                message: t('projectSettings.bannerOfflineDesc'),
            },
        });
        return;
    }

    projectConfigCache.getState().patchEntry(key, {
        loading: true,
        error: null,
    });

    const result = await machineProjectConfigInspect(cleanMachineId, normalizedPath);
    if (inspectSeqByKey.get(key) !== seq) return;

    if (result.ok) {
        projectConfigCache.getState().setEntry(key, {
            snapshot: result.snapshot,
            loading: false,
            error: null,
            updatedAt: Date.now(),
        });
    } else {
        projectConfigCache.getState().patchEntry(key, {
            loading: false,
            error: {
                kind: result.errorKind,
                message: result.errorMessage,
            },
        });
    }
}

export async function mutateProjectConfigCache(
    machineId: string,
    directory: string,
    action: ProjectConfigMutateAction,
): Promise<ProjectConfigMutateResult> {
    const cleanMachineId = machineId.trim();
    const normalizedPath = normalizeProjectPath(directory);
    const key = normalizeProjectSettingsKey(cleanMachineId, normalizedPath);

    projectConfigCache.getState().setMutating(key, true);
    try {
        const result = await machineProjectConfigMutate(cleanMachineId, normalizedPath, action);
        if (result.ok) {
            // Bump seq so any stale in-flight inspect cannot clobber the post-mutation snapshot
            inspectSeqByKey.set(key, (inspectSeqByKey.get(key) ?? 0) + 1);
            projectConfigCache.getState().setEntry(key, {
                snapshot: result.snapshot,
                loading: false,
                error: null,
                updatedAt: Date.now(),
            });
        } else if (result.errorKind === 'offline' || result.errorKind === 'cliTooOld') {
            projectConfigCache.getState().patchEntry(key, {
                loading: false,
                error: {
                    kind: result.errorKind,
                    message: result.errorMessage,
                },
            });
        }
        return result;
    } finally {
        projectConfigCache.getState().setMutating(key, false);
    }
}

export function useProjectConfig(
    machineId: string,
    directory: string,
    machineOnline: boolean,
) {
    const cleanMachineId = machineId.trim();
    const normalizedPath = React.useMemo(() => normalizeProjectPath(directory), [directory]);
    const key = cleanMachineId && normalizedPath
        ? normalizeProjectSettingsKey(cleanMachineId, normalizedPath)
        : '';

    const entry = projectConfigCache((state) => (key ? state.entries[key] : undefined));
    const mutating = projectConfigCache((state) => (key ? Boolean(state.mutatingKeys[key]) : false));

    const refresh = React.useCallback(async () => {
        if (!cleanMachineId || !normalizedPath) return;
        await refreshProjectConfigCache(cleanMachineId, normalizedPath, machineOnline);
    }, [cleanMachineId, normalizedPath, machineOnline]);

    const mutate = React.useCallback(
        async (action: ProjectConfigMutateAction): Promise<ProjectConfigMutateResult> => {
            if (!cleanMachineId || !normalizedPath) {
                return {
                    ok: false,
                    errorKind: 'failed',
                    errorMessage: t('projectSettings.saveFailed'),
                };
            }
            return mutateProjectConfigCache(cleanMachineId, normalizedPath, action);
        },
        [cleanMachineId, normalizedPath],
    );

    // Fetch on first visit, or auto-recover if the machine came back online after an offline error
    React.useEffect(() => {
        if (!key) return;
        const current = projectConfigCache.getState().entries[key];
        if (!current) {
            void refreshProjectConfigCache(cleanMachineId, normalizedPath, machineOnline);
            return;
        }
        if (machineOnline && current.error?.kind === 'offline' && !current.loading) {
            void refreshProjectConfigCache(cleanMachineId, normalizedPath, true);
        }
    }, [key, cleanMachineId, normalizedPath, machineOnline]);

    return {
        snapshot: entry?.snapshot ?? null,
        loading: entry?.loading ?? false,
        error: entry?.error ?? null,
        mutating,
        refresh,
        mutate,
    };
}
