import {
    isModelListingAgent,
    isModelModeFormat,
    isPermissionModeForAgent,
    type PermissionMode,
    type PermissionModeAgent,
    type ProjectManagedSettings,
} from 'happy-wire';
import type { AgentChoice } from '@/utils/agentChoice';
import type { CustomMcpServer } from '@/sync/settings';
import type { NewSessionMcpDraft } from '@/sync/mcp/newSessionMcpDraft';
import type { ComputeNextMcpMemoryParams, NextMcpMemory } from '@/sync/mcp/sessionMcp';
import {
    BUILTIN_MCP_DOOTASK_KEY,
    BUILTIN_MCP_GITHUB_KEY,
    getProjectMcpOverride,
} from '@/utils/projectSettings';

export type ProjectAgentAvailability = Partial<Record<AgentChoice, boolean | null>>;

export interface GlobalMcpDefaults {
    dootaskEnabled: boolean;
    githubEnabled: boolean;
    enabledCustomIds: readonly string[];
}

export interface ResolveProjectDefaultAgentResult {
    agentChoice: AgentChoice;
    applied: boolean;
}

export interface ResolveProjectMcpDraftParams {
    globalDefaults: GlobalMcpDefaults;
    customMcpServers: readonly Pick<CustomMcpServer, 'id'>[];
    managedSettings?: ProjectManagedSettings | null;
    dootaskLocked: boolean;
}

export interface ResolveProjectSessionDefaultsParams {
    managedSettings?: ProjectManagedSettings | null;
    fallbackAgent: AgentChoice;
    lockAgent?: boolean;
    cliAvailability?: ProjectAgentAvailability | null;
    globalMcpDefaults: GlobalMcpDefaults;
    customMcpServers: readonly Pick<CustomMcpServer, 'id'>[];
    dootaskLocked: boolean;
    extraEnvVars?: Record<string, string> | null;
}

export interface ResolvedProjectSessionDefaults {
    agentChoice: AgentChoice;
    appliedDefaultAgent: boolean;
    defaultModelMode?: string;
    defaultPermissionMode?: PermissionMode;
    mcpDraft: NewSessionMcpDraft;
    environmentVariables?: Record<string, string>;
}

function toPermissionModeAgent(agent: AgentChoice): PermissionModeAgent {
    return agent === 'qodercn' ? 'qoder' : agent;
}

/**
 * Resolves the effective AgentChoice for a project, honoring `managedSettings.defaultAgent`
 * when it is a valid agent, not explicitly locked by caller context, and not detected as unavailable.
 */
export function resolveProjectDefaultAgent(
    managedSettings: ProjectManagedSettings | null | undefined,
    fallbackAgent: AgentChoice,
    options?: {
        cliAvailability?: ProjectAgentAvailability | null;
        lockAgent?: boolean;
    },
): ResolveProjectDefaultAgentResult {
    if (options?.lockAgent) {
        return { agentChoice: fallbackAgent, applied: false };
    }
    const candidate = managedSettings?.defaultAgent;
    if (!candidate || !isModelListingAgent(candidate)) {
        return { agentChoice: fallbackAgent, applied: false };
    }
    if (options?.cliAvailability && options.cliAvailability[candidate] === false) {
        return { agentChoice: fallbackAgent, applied: false };
    }
    return { agentChoice: candidate, applied: true };
}

/**
 * Resolves a project's `defaultModelMode` for `effectiveAgent`.
 * If the project pinned a different `defaultAgent`, its model mode is not carried over to another agent.
 */
export function resolveProjectDefaultModelMode(
    managedSettings: ProjectManagedSettings | null | undefined,
    effectiveAgent: AgentChoice,
): string | undefined {
    const raw = managedSettings?.defaultModelMode?.trim();
    if (!raw || !isModelModeFormat(raw)) {
        return undefined;
    }
    if (managedSettings?.defaultAgent && managedSettings.defaultAgent !== effectiveAgent) {
        return undefined;
    }
    return raw;
}

/**
 * Resolves a project's `defaultPermissionMode` for `effectiveAgent`, validating compatibility.
 * If the project pinned a different `defaultAgent`, its permission mode is not carried over.
 */
export function resolveProjectDefaultPermissionMode(
    managedSettings: ProjectManagedSettings | null | undefined,
    effectiveAgent: AgentChoice,
): PermissionMode | undefined {
    const mode = managedSettings?.defaultPermissionMode;
    if (!mode) {
        return undefined;
    }
    if (managedSettings?.defaultAgent && managedSettings.defaultAgent !== effectiveAgent) {
        return undefined;
    }
    if (!isPermissionModeForAgent(toPermissionModeAgent(effectiveAgent), mode)) {
        return undefined;
    }
    return mode;
}

/**
 * Computes the initial `/new` session MCP draft by layering project tri-state `mcpOverrides`
 * (`'on' | 'off' | 'inherit'`) over global `lastUsedSessionMcp*` defaults without breaking
 * DooTask task-entry locking.
 */
export function resolveProjectMcpDraft(params: ResolveProjectMcpDraftParams): NewSessionMcpDraft {
    const { globalDefaults, customMcpServers, managedSettings, dootaskLocked } = params;

    const dootaskOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_DOOTASK_KEY);
    const dootaskEnabled = dootaskLocked
        ? globalDefaults.dootaskEnabled
        : dootaskOverride === 'on'
            ? true
            : dootaskOverride === 'off'
                ? false
                : globalDefaults.dootaskEnabled;

    const githubOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_GITHUB_KEY);
    const githubEnabled = githubOverride === 'on'
        ? true
        : githubOverride === 'off'
            ? false
            : globalDefaults.githubEnabled;

    const globalCustomSet = new Set(globalDefaults.enabledCustomIds);
    const enabledCustomIds: string[] = [];
    const seenIds = new Set<string>();

    for (const server of customMcpServers) {
        if (seenIds.has(server.id)) continue;
        seenIds.add(server.id);
        const override = getProjectMcpOverride(managedSettings, server.id);
        const enabled = override === 'on'
            ? true
            : override === 'off'
                ? false
                : globalCustomSet.has(server.id);
        if (enabled) {
            enabledCustomIds.push(server.id);
        }
    }

    return {
        dootaskEnabled,
        githubEnabled,
        enabledCustomIds,
        dootaskLocked,
    };
}

/**
 * Builds the `environmentVariables` map for `machineSpawnNewSession` by merging project-managed
 * `envVars` (skipping empty keys) with any per-launch `extraEnvVars` (which take precedence).
 * Returns `undefined` if no valid variables remain.
 */
export function mergeProjectSpawnEnvVars(
    managedSettings: ProjectManagedSettings | null | undefined,
    extraEnvVars?: Record<string, string> | null,
): Record<string, string> | undefined {
    const merged: Record<string, string> = {};

    if (managedSettings?.envVars) {
        for (const entry of managedSettings.envVars) {
            const key = entry.key.trim();
            if (!key) continue;
            merged[key] = entry.value;
        }
    }

    if (extraEnvVars) {
        for (const [rawKey, value] of Object.entries(extraEnvVars)) {
            const key = rawKey.trim();
            if (!key) continue;
            merged[key] = value;
        }
    }

    return Object.keys(merged).length > 0 ? merged : undefined;
}

export interface ComputeProjectAwareMcpMemoryParams extends ComputeNextMcpMemoryParams {
    previousCustomIds: readonly string[];
    managedSettings?: ProjectManagedSettings | null;
}

/**
 * Computes global `lastUsedSessionMcp*` updates on session creation while ensuring
 * project-level MCP overrides (`'on'` / `'off'`) never pollute global defaults.
 */
export function computeNextMcpMemoryWithProjectOverrides(
    params: ComputeProjectAwareMcpMemoryParams,
): NextMcpMemory {
    const { managedSettings, previousCustomIds } = params;

    const dootaskOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_DOOTASK_KEY);
    const githubOverride = getProjectMcpOverride(managedSettings, BUILTIN_MCP_GITHUB_KEY);

    const nextDooTask =
        params.lockedDooTask || !params.dootaskConnected || dootaskOverride !== 'inherit'
            ? params.previousDooTaskMemory
            : params.enableDooTask;

    const nextGitHub =
        !params.githubConnected || githubOverride !== 'inherit'
            ? params.previousGitHubMemory
            : params.enableGitHub;

    const previousCustomSet = new Set(previousCustomIds);
    const enabledCustomSet = new Set(params.enabledCustomIds);
    const mergedCustomIds: string[] = [];
    const seenIds = new Set<string>();

    for (const server of params.customMcpServers) {
        if (seenIds.has(server.id)) continue;
        seenIds.add(server.id);
        const override = getProjectMcpOverride(managedSettings, server.id);
        const keep = override !== 'inherit'
            ? previousCustomSet.has(server.id)
            : enabledCustomSet.has(server.id);
        if (keep) {
            mergedCustomIds.push(server.id);
        }
    }

    return {
        lastUsedSessionMcpDooTask: nextDooTask,
        lastUsedSessionMcpGitHub: nextGitHub,
        lastUsedSessionMcpIds: mergedCustomIds,
    };
}

/**
 * Pure all-in-one resolver for initializing `/new` session parameters and spawn env vars
 * from a project's `ProjectManagedSettings`.
 */
export function resolveProjectSessionDefaults(
    params: ResolveProjectSessionDefaultsParams,
): ResolvedProjectSessionDefaults {
    const agentResolution = resolveProjectDefaultAgent(
        params.managedSettings,
        params.fallbackAgent,
        {
            cliAvailability: params.cliAvailability,
            lockAgent: params.lockAgent,
        },
    );

    const defaultModelMode = resolveProjectDefaultModelMode(
        params.managedSettings,
        agentResolution.agentChoice,
    );

    const defaultPermissionMode = resolveProjectDefaultPermissionMode(
        params.managedSettings,
        agentResolution.agentChoice,
    );

    const mcpDraft = resolveProjectMcpDraft({
        globalDefaults: params.globalMcpDefaults,
        customMcpServers: params.customMcpServers,
        managedSettings: params.managedSettings,
        dootaskLocked: params.dootaskLocked,
    });

    const environmentVariables = mergeProjectSpawnEnvVars(
        params.managedSettings,
        params.extraEnvVars,
    );

    return {
        agentChoice: agentResolution.agentChoice,
        appliedDefaultAgent: agentResolution.applied,
        defaultModelMode,
        defaultPermissionMode,
        mcpDraft,
        environmentVariables,
    };
}
