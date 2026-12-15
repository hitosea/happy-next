import { describe, expect, it } from 'vitest';
import type { ProjectManagedSettings } from 'happy-wire';
import type { CustomMcpServer } from '@/sync/settings';
import { BUILTIN_MCP_DOOTASK_KEY, BUILTIN_MCP_GITHUB_KEY } from './projectSettings';
import {
    computeNextMcpMemoryWithProjectOverrides,
    mergeProjectSpawnEnvVars,
    resolveProjectDefaultAgent,
    resolveProjectDefaultModelMode,
    resolveProjectDefaultPermissionMode,
    resolveProjectMcpDraft,
    resolveProjectSessionDefaults,
} from './projectSessionDefaults';

const CUSTOM_SERVERS: CustomMcpServer[] = [
    {
        id: 'srv-context7',
        name: 'context7',
        label: 'Context7',
        transport: 'http',
        url: 'https://mcp.context7.com/mcp',
        source: 'curated',
    },
    {
        id: 'srv-linear',
        name: 'linear',
        label: 'Linear',
        transport: 'http',
        url: 'https://mcp.linear.app/mcp',
        source: 'custom',
    },
    {
        id: 'srv-sentry',
        name: 'sentry',
        label: 'Sentry',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@sentry/mcp-server'],
        source: 'custom',
    },
];

describe('projectSessionDefaults', () => {
    describe('resolveProjectDefaultAgent', () => {
        it('selects project defaultAgent when installed or availability unknown', () => {
            expect(
                resolveProjectDefaultAgent(
                    { defaultAgent: 'codex' },
                    'claude',
                    { cliAvailability: { claude: true, codex: true } },
                ),
            ).toEqual({ agentChoice: 'codex', applied: true });

            expect(
                resolveProjectDefaultAgent(
                    { defaultAgent: 'qodercn' },
                    'claude',
                    { cliAvailability: { claude: null, qodercn: null } },
                ),
            ).toEqual({ agentChoice: 'qodercn', applied: true });
        });

        it('falls back when defaultAgent is unavailable on machine or locked', () => {
            expect(
                resolveProjectDefaultAgent(
                    { defaultAgent: 'codex' },
                    'claude',
                    { cliAvailability: { claude: true, codex: false } },
                ),
            ).toEqual({ agentChoice: 'claude', applied: false });

            expect(
                resolveProjectDefaultAgent(
                    { defaultAgent: 'codex' },
                    'gemini',
                    { cliAvailability: { codex: true, gemini: true }, lockAgent: true },
                ),
            ).toEqual({ agentChoice: 'gemini', applied: false });
        });
    });

    describe('resolveProjectDefaultModelMode & resolveProjectDefaultPermissionMode', () => {
        it('returns model and permission mode when compatible with effective agent', () => {
            const managed: ProjectManagedSettings = {
                defaultAgent: 'codex',
                defaultModelMode: 'gpt-5:high',
                defaultPermissionMode: 'full-auto',
            };
            expect(resolveProjectDefaultModelMode(managed, 'codex')).toBe('gpt-5:high');
            expect(resolveProjectDefaultPermissionMode(managed, 'codex')).toBe('full-auto');
        });

        it('skips model and permission mode when pinned defaultAgent differs from effective agent', () => {
            const managed: ProjectManagedSettings = {
                defaultAgent: 'codex',
                defaultModelMode: 'gpt-5:high',
                defaultPermissionMode: 'full-auto',
            };
            expect(resolveProjectDefaultModelMode(managed, 'claude')).toBeUndefined();
            expect(resolveProjectDefaultPermissionMode(managed, 'claude')).toBeUndefined();
        });

        it('applies model and permission mode against follow-global agent when valid', () => {
            const managed: ProjectManagedSettings = {
                defaultModelMode: 'claude-sonnet-4-5',
                defaultPermissionMode: 'acceptEdits',
            };
            expect(resolveProjectDefaultModelMode(managed, 'claude')).toBe('claude-sonnet-4-5');
            expect(resolveProjectDefaultPermissionMode(managed, 'claude')).toBe('acceptEdits');
            // acceptEdits is not valid for codex
            expect(resolveProjectDefaultPermissionMode(managed, 'codex')).toBeUndefined();
            // acceptEdits is valid for qodercn (mapped to qoder permission modes)
            expect(resolveProjectDefaultPermissionMode(managed, 'qodercn')).toBe('acceptEdits');
        });

        it('rejects malformed model modes', () => {
            expect(resolveProjectDefaultModelMode({ defaultModelMode: '   ' }, 'claude')).toBeUndefined();
            expect(resolveProjectDefaultModelMode({ defaultModelMode: 'bad model id!' }, 'claude')).toBeUndefined();
        });
    });

    describe('resolveProjectMcpDraft', () => {
        it('applies tri-state overrides (on / off / inherit) on top of global defaults', () => {
            const draft = resolveProjectMcpDraft({
                globalDefaults: {
                    dootaskEnabled: false,
                    githubEnabled: true,
                    enabledCustomIds: ['srv-context7', 'srv-linear'],
                },
                customMcpServers: CUSTOM_SERVERS,
                managedSettings: {
                    mcpOverrides: {
                        [BUILTIN_MCP_DOOTASK_KEY]: 'on',
                        [BUILTIN_MCP_GITHUB_KEY]: 'off',
                        'srv-linear': 'off',
                        'srv-sentry': 'on',
                        'srv-context7': 'inherit',
                    },
                },
                dootaskLocked: false,
            });

            expect(draft).toEqual({
                dootaskEnabled: true,
                githubEnabled: false,
                enabledCustomIds: ['srv-context7', 'srv-sentry'],
                dootaskLocked: false,
            });
        });

        it('preserves DooTask task entry lock even when project sets builtin:dootask to off', () => {
            const draft = resolveProjectMcpDraft({
                globalDefaults: {
                    dootaskEnabled: false,
                    githubEnabled: false,
                    enabledCustomIds: [],
                },
                customMcpServers: CUSTOM_SERVERS,
                managedSettings: {
                    mcpOverrides: {
                        [BUILTIN_MCP_DOOTASK_KEY]: 'off',
                        [BUILTIN_MCP_GITHUB_KEY]: 'on',
                    },
                },
                dootaskLocked: true,
            });

            expect(draft).toEqual({
                dootaskEnabled: false,
                githubEnabled: true,
                enabledCustomIds: [],
                dootaskLocked: true,
            });
        });

        it('ignores deleted custom server IDs even if overridden to on', () => {
            const draft = resolveProjectMcpDraft({
                globalDefaults: {
                    dootaskEnabled: false,
                    githubEnabled: false,
                    enabledCustomIds: ['srv-deleted'],
                },
                customMcpServers: CUSTOM_SERVERS,
                managedSettings: {
                    mcpOverrides: {
                        'srv-removed': 'on',
                    },
                },
                dootaskLocked: false,
            });

            expect(draft.enabledCustomIds).toEqual([]);
        });
    });

    describe('mergeProjectSpawnEnvVars', () => {
        it('filters empty keys, deduplicates project env vars, and lets extraEnvVars override', () => {
            const env = mergeProjectSpawnEnvVars(
                {
                    envVars: [
                        { key: '   ', value: 'ignored' },
                        { key: 'API_BASE', value: 'https://old.example.com' },
                        { key: ' API_BASE ', value: 'https://project.example.com' },
                        { key: 'SECRET_TOKEN', value: 'proj-secret', secret: true },
                    ],
                },
                {
                    SECRET_TOKEN: 'launch-override',
                    GH_TOKEN: 'ghp_123',
                },
            );

            expect(env).toEqual({
                API_BASE: 'https://project.example.com',
                SECRET_TOKEN: 'launch-override',
                GH_TOKEN: 'ghp_123',
            });
        });

        it('returns undefined when no valid env vars exist', () => {
            expect(mergeProjectSpawnEnvVars(undefined, undefined)).toBeUndefined();
            expect(mergeProjectSpawnEnvVars({ envVars: [{ key: '  ', value: 'x' }] }, {})).toBeUndefined();
        });
    });

    describe('computeNextMcpMemoryWithProjectOverrides', () => {
        it('does not pollute global lastUsedSessionMcp* for servers overridden by the project', () => {
            const next = computeNextMcpMemoryWithProjectOverrides({
                lockedDooTask: false,
                dootaskConnected: true,
                enableDooTask: true, // came from project override 'on'
                previousDooTaskMemory: false,
                githubConnected: true,
                enableGitHub: false, // came from project override 'off'
                previousGitHubMemory: true,
                enabledCustomIds: ['srv-sentry'], // srv-linear turned off by project, srv-sentry turned on by project, srv-context7 toggled off manually (inherit)
                previousCustomIds: ['srv-context7', 'srv-linear'],
                customMcpServers: CUSTOM_SERVERS,
                managedSettings: {
                    mcpOverrides: {
                        [BUILTIN_MCP_DOOTASK_KEY]: 'on',
                        [BUILTIN_MCP_GITHUB_KEY]: 'off',
                        'srv-linear': 'off',
                        'srv-sentry': 'on',
                    },
                },
            });

            expect(next).toEqual({
                lastUsedSessionMcpDooTask: false, // preserved global memory
                lastUsedSessionMcpGitHub: true,   // preserved global memory
                // srv-linear kept from previousCustomIds (overridden); srv-sentry excluded from previousCustomIds (overridden);
                // srv-context7 updated to off because it was 'inherit' and user turned it off
                lastUsedSessionMcpIds: ['srv-linear'],
            });
        });
    });

    describe('resolveProjectSessionDefaults', () => {
        it('resolves complete project defaults end-to-end', () => {
            const resolved = resolveProjectSessionDefaults({
                managedSettings: {
                    defaultAgent: 'codex',
                    defaultModelMode: 'gpt-5:medium',
                    defaultPermissionMode: 'full-auto',
                    mcpOverrides: {
                        [BUILTIN_MCP_GITHUB_KEY]: 'on',
                        'srv-context7': 'off',
                    },
                    envVars: [{ key: 'NODE_ENV', value: 'staging' }],
                },
                fallbackAgent: 'claude',
                cliAvailability: { claude: true, codex: true },
                globalMcpDefaults: {
                    dootaskEnabled: false,
                    githubEnabled: false,
                    enabledCustomIds: ['srv-context7', 'srv-linear'],
                },
                customMcpServers: CUSTOM_SERVERS,
                dootaskLocked: false,
            });

            expect(resolved).toEqual({
                agentChoice: 'codex',
                appliedDefaultAgent: true,
                defaultModelMode: 'gpt-5:medium',
                defaultPermissionMode: 'full-auto',
                mcpDraft: {
                    dootaskEnabled: false,
                    githubEnabled: true,
                    enabledCustomIds: ['srv-linear'],
                    dootaskLocked: false,
                },
                environmentVariables: {
                    NODE_ENV: 'staging',
                },
            });
        });

        it('gracefully falls back when project defaultAgent is not installed on machine', () => {
            const resolved = resolveProjectSessionDefaults({
                managedSettings: {
                    defaultAgent: 'codex',
                    defaultModelMode: 'gpt-5:medium',
                    defaultPermissionMode: 'full-auto',
                    envVars: [{ key: 'FOO', value: 'bar' }],
                },
                fallbackAgent: 'claude',
                cliAvailability: { claude: true, codex: false },
                globalMcpDefaults: {
                    dootaskEnabled: false,
                    githubEnabled: false,
                    enabledCustomIds: [],
                },
                customMcpServers: CUSTOM_SERVERS,
                dootaskLocked: false,
            });

            expect(resolved.agentChoice).toBe('claude');
            expect(resolved.appliedDefaultAgent).toBe(false);
            expect(resolved.defaultModelMode).toBeUndefined();
            expect(resolved.defaultPermissionMode).toBeUndefined();
            expect(resolved.environmentVariables).toEqual({ FOO: 'bar' });
        });
    });
});
