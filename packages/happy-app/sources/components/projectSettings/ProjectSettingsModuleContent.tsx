import * as React from 'react';
import type { StyleProp, ViewStyle } from 'react-native';
import type {
    ProjectAgent,
    ProjectConfigInspectResponse,
    ProjectConfigMutateAction,
    ProjectEnvVar,
    ProjectManagedSettings,
    ProjectMcpOverride,
} from 'happy-wire';
import type { ProjectConfigRpcErrorKind } from '@/sync/ops';
import { filterCreatableInstructionFiles } from '@/utils/projectSettings';
import { NativeConfigBanner } from './NativeConfigBanner';
import { ClaudeMemorySection } from './ClaudeMemorySection';
import { ProjectInstructionsSection } from './ProjectInstructionsSection';
import { ProjectPermissionsSection } from './ProjectPermissionsSection';
import { ProjectSkillsSection } from './ProjectSkillsSection';
import { SessionDefaultsSection } from './SessionDefaultsSection';
import { ProjectMcpSection } from './ProjectMcpSection';
import { ProjectEnvAndCommandsSection } from './ProjectEnvAndCommandsSection';
import { isNativeProjectSettingsModule, type ProjectSettingsModuleId } from './modules';

export function canShowAddActionForModule(
    moduleId: ProjectSettingsModuleId,
    snapshot: ProjectConfigInspectResponse | null,
    installedAgents: ReadonlySet<ProjectAgent> | null,
): boolean {
    if (moduleId === 'memory') {
        return Boolean(snapshot);
    }
    if (moduleId === 'instructions') {
        if (!snapshot) return false;
        return filterCreatableInstructionFiles(snapshot.instructionFiles, installedAgents).length > 0;
    }
    if (moduleId === 'env') {
        return true;
    }
    return false;
}

export interface ProjectSettingsModuleContentProps {
    moduleId: ProjectSettingsModuleId;
    machineId: string;
    projectName: string;
    snapshot: ProjectConfigInspectResponse | null;
    nativeBannerStatus: 'loading' | 'offline' | 'cliTooOld' | 'error' | null;
    inspectError: { kind: ProjectConfigRpcErrorKind; message: string } | null;
    mutating: boolean;
    installedAgents: ReadonlySet<ProjectAgent> | null;
    managedSettings?: ProjectManagedSettings;
    projectRepoKeys: readonly string[];
    addFormOpen: boolean;
    onAddFormOpenChange: (open: boolean) => void;
    onRetry: () => void;
    onMutate: (action: ProjectConfigMutateAction) => Promise<boolean>;
    onUpdateManaged: (patch: Partial<ProjectManagedSettings>) => void;
    onSetMcpOverride: (serverKey: string, override: ProjectMcpOverride) => void;
    onUpdateEnvVars: (envVars: ProjectEnvVar[] | undefined) => void;
    firstGroupHeaderStyle?: StyleProp<ViewStyle>;
}

export const ProjectSettingsModuleContent = React.memo<ProjectSettingsModuleContentProps>(({
    moduleId,
    machineId,
    projectName,
    snapshot,
    nativeBannerStatus,
    inspectError,
    mutating,
    installedAgents,
    managedSettings,
    projectRepoKeys,
    addFormOpen,
    onAddFormOpenChange,
    onRetry,
    onMutate,
    onUpdateManaged,
    onSetMcpOverride,
    onUpdateEnvVars,
    firstGroupHeaderStyle,
}) => {
    if (isNativeProjectSettingsModule(moduleId)) {
        if (!snapshot) {
            return (
                <NativeConfigBanner
                    status={nativeBannerStatus ?? 'loading'}
                    errorKind={inspectError?.kind}
                    errorMessage={inspectError?.message}
                    onRetry={nativeBannerStatus !== 'loading' ? onRetry : undefined}
                />
            );
        }

        const hasTopBanner = Boolean(nativeBannerStatus && nativeBannerStatus !== 'loading');
        const effectiveFirstGroupHeaderStyle = hasTopBanner ? undefined : firstGroupHeaderStyle;

        return (
            <>
                {hasTopBanner && nativeBannerStatus && nativeBannerStatus !== 'loading' ? (
                    <NativeConfigBanner
                        status={nativeBannerStatus}
                        errorKind={inspectError?.kind}
                        errorMessage={inspectError?.message}
                        onRetry={onRetry}
                        compact
                    />
                ) : null}

                {moduleId === 'memory' ? (
                    <ClaudeMemorySection
                        snapshot={snapshot.claudeMemories}
                        mutating={mutating}
                        onMutate={onMutate}
                        addFormOpen={addFormOpen}
                        onAddFormOpenChange={onAddFormOpenChange}
                        firstGroupHeaderStyle={effectiveFirstGroupHeaderStyle}
                    />
                ) : null}

                {moduleId === 'instructions' ? (
                    <ProjectInstructionsSection
                        files={snapshot.instructionFiles}
                        projectName={projectName}
                        mutating={mutating}
                        onMutate={onMutate}
                        installedAgents={installedAgents}
                        createPickerOpen={addFormOpen}
                        onCreatePickerOpenChange={onAddFormOpenChange}
                        firstGroupHeaderStyle={effectiveFirstGroupHeaderStyle}
                    />
                ) : null}

                {moduleId === 'permissions' ? (
                    <ProjectPermissionsSection
                        trustStates={snapshot.trustStates}
                        permissionRules={snapshot.permissionRules}
                        mutating={mutating}
                        onMutate={onMutate}
                        installedAgents={installedAgents}
                        firstGroupHeaderStyle={effectiveFirstGroupHeaderStyle}
                    />
                ) : null}

                {moduleId === 'skills' ? (
                    <ProjectSkillsSection
                        skills={snapshot.skills}
                        firstGroupHeaderStyle={effectiveFirstGroupHeaderStyle}
                    />
                ) : null}
            </>
        );
    }

    if (moduleId === 'defaults') {
        return (
            <SessionDefaultsSection
                machineId={machineId}
                managedSettings={managedSettings}
                onUpdate={onUpdateManaged}
                firstGroupHeaderStyle={firstGroupHeaderStyle}
            />
        );
    }

    if (moduleId === 'mcp') {
        return (
            <ProjectMcpSection
                managedSettings={managedSettings}
                repoMcpConfigs={snapshot?.repoMcpConfigs}
                onSetMcpOverride={onSetMcpOverride}
                firstGroupHeaderStyle={firstGroupHeaderStyle}
            />
        );
    }

    return (
        <ProjectEnvAndCommandsSection
            managedSettings={managedSettings}
            projectRepoKeys={projectRepoKeys}
            onUpdateEnvVars={onUpdateEnvVars}
            addFormOpen={addFormOpen}
            onAddFormOpenChange={onAddFormOpenChange}
            firstGroupHeaderStyle={firstGroupHeaderStyle}
        />
    );
});
