import type { ComponentProps } from 'react';
import type { Ionicons } from '@expo/vector-icons';
import {
    MODEL_MODE_DEFAULT,
    formatModelDisplay,
    parseModelMode,
    type ProjectAgent,
    type ProjectConfigInspectResponse,
    type ProjectManagedSettings,
} from 'happy-wire';
import type { ProjectConfigRpcErrorKind } from '@/sync/ops';
import {
    filterVisibleTrustStates,
    isNativeProjectSettingsModule,
    isProjectSettingsModuleId,
    resolveInitialProjectSettingsModule,
    resolveWideFallbackModule,
    shouldShowClaudeMemoryModule,
    type ProjectSettingsModuleId,
} from '@/utils/projectSettings';
import { formatAgentLabel, formatPermissionModeLabel } from './shared';
import { t } from '@/text';

export {
    isNativeProjectSettingsModule,
    isProjectSettingsModuleId,
    resolveInitialProjectSettingsModule,
    resolveWideFallbackModule,
    type ProjectSettingsModuleId,
};

export type ProjectSettingsGroupId = 'native' | 'managed';

export interface ProjectSettingsModuleSpec {
    id: ProjectSettingsModuleId;
    group: ProjectSettingsGroupId;
    icon: ComponentProps<typeof Ionicons>['name'];
    iconColor: string;
    getTitle: () => string;
}

export const PROJECT_SETTINGS_NATIVE_MODULES: readonly ProjectSettingsModuleSpec[] = [
    {
        id: 'memory',
        group: 'native',
        icon: 'journal-outline',
        iconColor: '#5856D6',
        getTitle: () => t('projectSettings.hub.moduleMemoryTitle'),
    },
    {
        id: 'instructions',
        group: 'native',
        icon: 'document-text-outline',
        iconColor: '#007AFF',
        getTitle: () => t('projectSettings.hub.moduleInstructionsTitle'),
    },
    {
        id: 'permissions',
        group: 'native',
        icon: 'shield-checkmark-outline',
        iconColor: '#34C759',
        getTitle: () => t('projectSettings.hub.modulePermissionsTitle'),
    },
    {
        id: 'skills',
        group: 'native',
        icon: 'sparkles-outline',
        iconColor: '#FF9500',
        getTitle: () => t('projectSettings.hub.moduleSkillsTitle'),
    },
];

export const PROJECT_SETTINGS_MANAGED_MODULES: readonly ProjectSettingsModuleSpec[] = [
    {
        id: 'defaults',
        group: 'managed',
        icon: 'options-outline',
        iconColor: '#007AFF',
        getTitle: () => t('projectSettings.hub.moduleDefaultsTitle'),
    },
    {
        id: 'mcp',
        group: 'managed',
        icon: 'extension-puzzle-outline',
        iconColor: '#7C3AED',
        getTitle: () => t('projectSettings.hub.moduleMcpTitle'),
    },
    {
        id: 'env',
        group: 'managed',
        icon: 'terminal-outline',
        iconColor: '#8E8E93',
        getTitle: () => t('projectSettings.hub.moduleEnvTitle'),
    },
];

export const ALL_PROJECT_SETTINGS_MODULES: readonly ProjectSettingsModuleSpec[] = [
    ...PROJECT_SETTINGS_NATIVE_MODULES,
    ...PROJECT_SETTINGS_MANAGED_MODULES,
];

export function getProjectSettingsModuleSpec(id: ProjectSettingsModuleId): ProjectSettingsModuleSpec {
    return ALL_PROJECT_SETTINGS_MODULES.find((m) => m.id === id) ?? PROJECT_SETTINGS_NATIVE_MODULES[0];
}

export function getVisibleNativeModules(
    installedAgents: ReadonlySet<ProjectAgent> | null,
    snapshot: ProjectConfigInspectResponse | null | undefined,
): ProjectSettingsModuleSpec[] {
    const showClaudeMemory = shouldShowClaudeMemoryModule(installedAgents, snapshot);
    return PROJECT_SETTINGS_NATIVE_MODULES.filter((mod) =>
        mod.id === 'memory' ? showClaudeMemory : true,
    );
}

export interface ModuleSummaryContext {
    snapshot: ProjectConfigInspectResponse | null;
    nativeStatus: 'ready' | 'loading' | 'offline' | 'cliTooOld' | 'error';
    managedSettings?: ProjectManagedSettings;
    boundQuickCommandsCount: number;
    fallbackAgent?: ProjectAgent;
    installedAgents: ReadonlySet<ProjectAgent> | null;
}

function nativeUnavailableLabel(status: Exclude<ModuleSummaryContext['nativeStatus'], 'ready'>): string {
    switch (status) {
        case 'loading':
            return t('projectSettings.hub.statusLoading');
        case 'offline':
            return t('projectSettings.hub.statusOffline');
        case 'cliTooOld':
            return t('projectSettings.hub.statusCliTooOld');
        case 'error':
            return t('projectSettings.hub.statusError');
    }
}

export function resolveNativeStatus(
    machineOnline: boolean,
    snapshot: ProjectConfigInspectResponse | null,
    inspectLoading: boolean,
    inspectError: { kind: ProjectConfigRpcErrorKind; message: string } | null,
): ModuleSummaryContext['nativeStatus'] {
    if (!machineOnline) return 'offline';
    if (inspectError?.kind === 'cliTooOld') return 'cliTooOld';
    if (inspectError?.kind === 'offline') return 'offline';
    if (inspectError) return 'error';
    if (snapshot) return 'ready';
    if (inspectLoading) return 'loading';
    return 'loading';
}

export function buildProjectSettingsModuleSummary(
    id: ProjectSettingsModuleId,
    ctx: ModuleSummaryContext,
): string {
    const { snapshot, nativeStatus, managedSettings, boundQuickCommandsCount, fallbackAgent = 'claude' } = ctx;

    switch (id) {
        case 'memory': {
            if (!snapshot) {
                return nativeUnavailableLabel(nativeStatus === 'ready' ? 'loading' : nativeStatus);
            }
            const { files, indexLineCount, indexLineLimit } = snapshot.claudeMemories;
            const memoryCount = files.filter((file) => !file.isIndex).length;
            return memoryCount > 0
                ? t('projectSettings.hub.memorySummary', {
                    count: memoryCount,
                    lines: indexLineCount,
                    limit: indexLineLimit,
                })
                : t('projectSettings.hub.memoryEmptySummary', {
                    lines: indexLineCount,
                    limit: indexLineLimit,
                });
        }
        case 'instructions': {
            if (!snapshot) {
                return nativeUnavailableLabel(nativeStatus === 'ready' ? 'loading' : nativeStatus);
            }
            const existing = snapshot.instructionFiles.filter((file) => file.exists);
            if (existing.length === 0) {
                return t('projectSettings.hub.instructionsEmptySummary');
            }
            const visible = existing.slice(0, 2).map((file) => file.relativePath);
            const remaining = existing.length - visible.length;
            if (remaining > 0) {
                visible.push(t('projectSettings.hub.instructionsMoreSuffix', { count: remaining }));
            }
            return visible.join(' · ');
        }
        case 'permissions': {
            if (!snapshot) {
                return nativeUnavailableLabel(nativeStatus === 'ready' ? 'loading' : nativeStatus);
            }
            const visibleTrust = filterVisibleTrustStates(snapshot.trustStates, ctx.installedAgents);
            const total = visibleTrust.length;
            const trusted = visibleTrust.filter((s) => s.trusted).length;
            return t('projectSettings.hub.permissionsSummary', {
                trusted,
                total,
                rules: snapshot.permissionRules.length,
            });
        }
        case 'skills': {
            if (!snapshot) {
                return nativeUnavailableLabel(nativeStatus === 'ready' ? 'loading' : nativeStatus);
            }
            return t('projectSettings.hub.skillsSummary', { count: snapshot.skills.length });
        }
        case 'defaults': {
            const parts: string[] = [];
            if (managedSettings?.defaultAgent) {
                parts.push(formatAgentLabel(managedSettings.defaultAgent));
            }
            if (managedSettings?.defaultModelMode) {
                if (managedSettings.defaultModelMode === MODEL_MODE_DEFAULT) {
                    parts.push(t('projectSettings.defaults.modelDefault'));
                } else {
                    const parsed = parseModelMode(
                        managedSettings.defaultModelMode,
                        managedSettings.defaultAgent ?? fallbackAgent,
                    );
                    parts.push(
                        formatModelDisplay(parsed.model, parsed.reasoningEffort)
                        ?? managedSettings.defaultModelMode,
                    );
                }
            }
            if (managedSettings?.defaultPermissionMode) {
                parts.push(
                    formatPermissionModeLabel(
                        managedSettings.defaultAgent ?? fallbackAgent,
                        managedSettings.defaultPermissionMode,
                    ),
                );
            }
            return parts.length > 0 ? parts.join(' · ') : t('projectSettings.defaults.followGlobal');
        }
        case 'mcp': {
            const overrideCount = Object.values(managedSettings?.mcpOverrides ?? {}).filter(
                (v) => v !== 'inherit',
            ).length;
            const repoServersCount = (snapshot?.repoMcpConfigs ?? []).reduce(
                (sum, cfg) => sum + cfg.servers.length,
                0,
            );
            const parts: string[] = [];
            if (overrideCount > 0) {
                parts.push(t('projectSettings.hub.mcpOverridesCount', { count: overrideCount }));
            }
            if (repoServersCount > 0) {
                parts.push(t('projectSettings.hub.mcpRepoServersCount', { count: repoServersCount }));
            }
            return parts.length > 0 ? parts.join(' · ') : t('projectSettings.defaults.followGlobal');
        }
        case 'env': {
            const envCount = managedSettings?.envVars?.length ?? 0;
            const parts: string[] = [];
            if (envCount > 0) {
                parts.push(t('projectSettings.hub.envVarsCount', { count: envCount }));
            }
            if (boundQuickCommandsCount > 0) {
                parts.push(t('projectSettings.hub.quickCommandsCount', { count: boundQuickCommandsCount }));
            }
            return parts.length > 0 ? parts.join(' · ') : t('projectSettings.hub.notConfigured');
        }
    }
}
