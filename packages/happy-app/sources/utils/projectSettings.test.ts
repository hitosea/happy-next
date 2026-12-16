import { describe, expect, it } from 'vitest';
import type { ProjectConfigInspectResponse, ProjectInstructionFile, ProjectManagedSettingsMap, ProjectTrustState } from 'happy-wire';
import {
    BUILTIN_MCP_DOOTASK_KEY,
    BUILTIN_MCP_GITHUB_KEY,
    buildProjectSettingsHref,
    buildProjectSettingsModuleHref,
    collectKnownProjects,
    extractMemoryPreview,
    extractProjectName,
    filterCreatableInstructionFiles,
    filterVisibleTrustStates,
    getInstalledMachineAgents,
    getProjectManagedSettings,
    getProjectMcpOverride,
    hasProjectSessionOverrides,
    isNativeProjectSettingsModule,
    isProjectManagedSettingsEmpty,
    isProjectSettingsModuleId,
    mergeProjectManagedSettings,
    removeProjectManagedSettings,
    resolveInitialProjectSettingsModule,
    resolveWideFallbackModule,
    sanitizeProjectDisplayName,
    sanitizeProjectManagedSettings,
    setProjectMcpOverride,
    shouldShowClaudeMemoryModule,
    shouldShowMemoryFilename,
    slugifyMemoryFilename,
} from './projectSettings';

describe('projectSettings utilities', () => {
    describe('buildProjectSettingsHref', () => {
        it('builds normalized query params without tab when omitted or all', () => {
            expect(buildProjectSettingsHref(' m1 ', '/Users/alice/app///')).toBe(
                '/project/settings?machineId=m1&path=%2FUsers%2Falice%2Fapp',
            );
            expect(buildProjectSettingsHref('m1', 'C:\\work\\repo\\', 'all')).toBe(
                '/project/settings?machineId=m1&path=C%3A%2Fwork%2Frepo',
            );
        });

        it('appends tab query parameter when specified', () => {
            expect(buildProjectSettingsHref('m1', '/repo/app', 'memory')).toBe(
                '/project/settings?machineId=m1&path=%2Frepo%2Fapp&tab=memory',
            );
            expect(buildProjectSettingsHref('m1', '/repo/app', 'managed')).toBe(
                '/project/settings?machineId=m1&path=%2Frepo%2Fapp&tab=managed',
            );
        });
    });

    describe('extractProjectName', () => {
        it('extracts directory basename and handles roots', () => {
            expect(extractProjectName('/Users/alice/workspaces/happy-next/')).toBe('happy-next');
            expect(extractProjectName('C:\\dev\\project\\')).toBe('project');
            expect(extractProjectName('/')).toBe('/');
            expect(extractProjectName('C:/')).toBe('C:/');
            expect(extractProjectName('   ')).toBe('');
        });
    });

    describe('managed settings read / merge / remove / sanitize', () => {
        it('reads settings using normalized key and falls back to equivalent unnormalized key', () => {
            const map: ProjectManagedSettingsMap = {
                'm1:/Users/alice/app/': { defaultAgent: 'claude' },
            };
            expect(getProjectManagedSettings(map, 'm1', '/Users/alice/app')).toEqual({
                defaultAgent: 'claude',
            });
            expect(getProjectManagedSettings(map, 'm1', '/Users/alice/other')).toBeUndefined();
        });

        it('detects empty settings properly', () => {
            expect(isProjectManagedSettingsEmpty(undefined)).toBe(true);
            expect(isProjectManagedSettingsEmpty({})).toBe(true);
            expect(isProjectManagedSettingsEmpty({ mcpOverrides: { a: 'inherit' }, envVars: [] })).toBe(true);
            expect(isProjectManagedSettingsEmpty({ defaultAgent: 'codex' })).toBe(false);
            expect(isProjectManagedSettingsEmpty({ mcpOverrides: { a: 'on' } })).toBe(false);
            expect(isProjectManagedSettingsEmpty({ envVars: [{ key: 'FOO', value: '1' }] })).toBe(false);
        });

        it('sanitizes inherit MCP overrides, empty env vars, and deduplicates env keys', () => {
            expect(
                sanitizeProjectManagedSettings({
                    defaultModelMode: '  claude-sonnet-4-5  ',
                    mcpOverrides: {
                        [BUILTIN_MCP_GITHUB_KEY]: 'on',
                        [BUILTIN_MCP_DOOTASK_KEY]: 'inherit',
                    },
                    envVars: [
                        { key: '  ', value: 'ignored' },
                        { key: 'API_KEY', value: 'old' },
                        { key: ' API_KEY ', value: 'new', secret: true },
                    ],
                }),
            ).toEqual({
                defaultModelMode: 'claude-sonnet-4-5',
                mcpOverrides: {
                    [BUILTIN_MCP_GITHUB_KEY]: 'on',
                },
                envVars: [{ key: 'API_KEY', value: 'new', secret: true }],
            });

            expect(
                sanitizeProjectManagedSettings({
                    mcpOverrides: { [BUILTIN_MCP_GITHUB_KEY]: 'inherit' },
                    envVars: [],
                }),
            ).toBeNull();
        });

        it('merges partial patches, canonicalizes alias keys, and prunes empty entries', () => {
            const initial: ProjectManagedSettingsMap = {
                'm1:/Users/alice/app/': { defaultAgent: 'claude', defaultPermissionMode: 'plan' },
            };

            const updated = mergeProjectManagedSettings(
                initial,
                'm1',
                '/Users/alice/app',
                { defaultModelMode: 'claude-opus-4' },
                1000,
            );
            expect(Object.keys(updated)).toEqual(['m1:/Users/alice/app']);
            expect(updated['m1:/Users/alice/app']).toEqual({
                defaultAgent: 'claude',
                defaultPermissionMode: 'plan',
                defaultModelMode: 'claude-opus-4',
                updatedAt: 1000,
            });

            const cleared = mergeProjectManagedSettings(
                updated,
                'm1',
                '/Users/alice/app',
                {
                    defaultAgent: undefined,
                    defaultPermissionMode: undefined,
                    defaultModelMode: undefined,
                },
                2000,
            );
            expect(cleared).toEqual({});
        });

        it('removes project settings cleanly', () => {
            const map: ProjectManagedSettingsMap = {
                'm1:/repo/a': { defaultAgent: 'claude' },
                'm1:/repo/b': { defaultAgent: 'codex' },
            };
            expect(removeProjectManagedSettings(map, 'm1', '/repo/a/')).toEqual({
                'm1:/repo/b': { defaultAgent: 'codex' },
            });
        });

        it('gets and sets MCP overrides with tri-state semantics', () => {
            expect(getProjectMcpOverride(undefined, BUILTIN_MCP_GITHUB_KEY)).toBe('inherit');

            const m1 = setProjectMcpOverride({}, 'm1', '/repo', BUILTIN_MCP_GITHUB_KEY, 'on', 500);
            expect(getProjectMcpOverride(m1['m1:/repo'], BUILTIN_MCP_GITHUB_KEY)).toBe('on');

            const m2 = setProjectMcpOverride(m1, 'm1', '/repo', BUILTIN_MCP_GITHUB_KEY, 'off', 600);
            expect(getProjectMcpOverride(m2['m1:/repo'], BUILTIN_MCP_GITHUB_KEY)).toBe('off');

            // Returning to inherit removes the override and prunes empty project record
            const m3 = setProjectMcpOverride(m2, 'm1', '/repo', BUILTIN_MCP_GITHUB_KEY, 'inherit', 700);
            expect(m3).toEqual({});
        });
    });

    describe('project displayName', () => {
        it('trims and caps custom names, dropping empty ones and ones equal to the directory name', () => {
            expect(sanitizeProjectDisplayName('  My App  ')).toBe('My App');
            expect(sanitizeProjectDisplayName('   ')).toBeUndefined();
            expect(sanitizeProjectDisplayName(undefined)).toBeUndefined();
            expect(sanitizeProjectDisplayName('x'.repeat(80))).toBe('x'.repeat(64));
            // Counted in characters, so emoji are never split
            expect(sanitizeProjectDisplayName('😀'.repeat(70))).toBe('😀'.repeat(64));
            expect(sanitizeProjectDisplayName('happy-next', '/Users/alice/happy-next')).toBeUndefined();
            expect(sanitizeProjectDisplayName(' Happy ', '/Users/alice/happy-next')).toBe('Happy');
        });

        it('treats a displayName as a meaningful setting, but not as a session override', () => {
            expect(isProjectManagedSettingsEmpty({ displayName: 'Happy' })).toBe(false);
            expect(isProjectManagedSettingsEmpty({ displayName: '  ' })).toBe(true);
            expect(hasProjectSessionOverrides({ displayName: 'Happy' })).toBe(false);
            expect(hasProjectSessionOverrides({ displayName: 'Happy', defaultAgent: 'codex' })).toBe(true);
            expect(hasProjectSessionOverrides(undefined)).toBe(false);
        });

        it('sanitizes displayName with the project path in mind', () => {
            expect(sanitizeProjectManagedSettings({ displayName: '  Happy  ' })).toEqual({ displayName: 'Happy' });
            expect(sanitizeProjectManagedSettings({ displayName: 'app' }, { path: '/repo/app' })).toBeNull();
            expect(sanitizeProjectManagedSettings({ displayName: 'app', defaultAgent: 'codex' }, { path: '/repo/app' }))
                .toEqual({ defaultAgent: 'codex' });
        });

        it('sets, renames and clears a displayName through merge, keeping other settings', () => {
            const named = mergeProjectManagedSettings({}, 'm1', '/repo/app/', { displayName: ' Main App ' }, 100);
            expect(named).toEqual({ 'm1:/repo/app': { displayName: 'Main App', updatedAt: 100 } });

            const withAgent = mergeProjectManagedSettings(named, 'm1', '/repo/app', { defaultAgent: 'codex' }, 200);
            expect(withAgent['m1:/repo/app']).toEqual({ displayName: 'Main App', defaultAgent: 'codex', updatedAt: 200 });

            // Empty restores the directory name; the other settings stay
            const cleared = mergeProjectManagedSettings(withAgent, 'm1', '/repo/app', { displayName: undefined }, 300);
            expect(cleared['m1:/repo/app']).toEqual({ defaultAgent: 'codex', updatedAt: 300 });

            // The directory name itself is no custom name: nothing left, so the entry goes
            expect(mergeProjectManagedSettings(named, 'm1', '/repo/app', { displayName: 'app' }, 400)).toEqual({});
        });
    });

    describe('slugifyMemoryFilename', () => {
        it('produces safe ASCII .md filenames, avoids collisions and MEMORY.md', () => {
            expect(slugifyMemoryFilename('Always run typecheck', 'feedback', [])).toBe(
                'feedback_always_run_typecheck.md',
            );
            expect(
                slugifyMemoryFilename('Always run typecheck', 'feedback', [
                    'feedback_always_run_typecheck.md',
                ]),
            ).toBe('feedback_always_run_typecheck_2.md');

            // Non-ASCII title falls back cleanly to timestamp-based safe filename
            const zhFile = slugifyMemoryFilename('提交前必须跑测试', 'feedback', [], 1700000000000);
            expect(zhFile).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/);
            expect(zhFile.toUpperCase()).not.toBe('MEMORY.MD');
        });
    });

    describe('collectKnownProjects', () => {
        it('aggregates and deduplicates projects from sessions, recentMachinePaths, favoriteDirectories, and projectSettings', () => {
            const projects = collectKnownProjects({
                machines: [
                    { id: 'm1', metadata: { host: 'macbook', homeDir: '/Users/alice', platform: 'darwin', happyCliVersion: '0.14.0', happyHomeDir: '/Users/alice/.happy' } },
                    { id: 'm2', metadata: { host: 'linux', homeDir: '/home/dev', platform: 'linux', happyCliVersion: '0.14.0', happyHomeDir: '/home/dev/.happy' } },
                ],
                sessions: [
                    {
                        active: true,
                        activeAt: 5000,
                        updatedAt: 5000,
                        metadata: {
                            path: '/Users/alice/src/happy-next',
                            host: 'macbook',
                            machineId: 'm1',
                            githubRepo: 'org/happy-next',
                        },
                    },
                    {
                        active: false,
                        activeAt: 3000,
                        updatedAt: 3500,
                        metadata: {
                            path: '/Users/alice/src/happy-next/.dev/worktree/feat',
                            worktreeBasePath: '/Users/alice/src/happy-next/',
                            host: 'macbook',
                            machineId: 'm1',
                        },
                    },
                ],
                recentMachinePaths: [
                    { machineId: 'm1', path: '~/src/happy-next' },
                    { machineId: 'm2', path: '/home/dev/backend/' },
                ],
                favoriteDirectories: [
                    '~/src/happy-next',
                    '~/Documents',
                ],
                projectSettings: {
                    'm2:/home/dev/backend': { defaultAgent: 'codex', updatedAt: 4000 },
                    'm2:/home/dev/configured-only': { defaultAgent: 'claude', updatedAt: 2000 },
                },
                defaultMachineId: 'm1',
            });

            expect(projects.map((p) => p.key)).toEqual([
                'm1:/Users/alice/src/happy-next',
                'm2:/home/dev/backend',
                'm2:/home/dev/configured-only',
                'm1:/Users/alice/Documents',
            ]);

            const happyNext = projects[0];
            expect(happyNext.name).toBe('happy-next');
            expect(happyNext.sessionCount).toBe(2);
            expect(happyNext.activeSessionCount).toBe(1);
            expect(happyNext.githubRepo).toBe('org/happy-next');
            expect(happyNext.sources).toEqual(expect.arrayContaining(['session', 'recent', 'favorite']));

            const backend = projects[1];
            expect(backend.hasManagedSettings).toBe(true);
            expect(backend.managedSettings?.defaultAgent).toBe('codex');
            expect(backend.sources).toEqual(expect.arrayContaining(['recent', 'settings']));

            const docs = projects[3];
            expect(docs.sources).toEqual(['favorite']);
        });

        it('names projects by their custom displayName, keeping the directory name', () => {
            const projects = collectKnownProjects({
                recentMachinePaths: [
                    { machineId: 'm1', path: '/repo/zeta' },
                    { machineId: 'm1', path: '/repo/alpha' },
                ],
                projectSettings: {
                    'm1:/repo/zeta': { displayName: 'Aardvark' },
                    // The directory name stored as a "custom" name is ignored
                    'm1:/repo/alpha': { displayName: 'alpha', defaultAgent: 'codex' },
                },
            });
            const zeta = projects.find((p) => p.path === '/repo/zeta')!;
            expect(zeta.name).toBe('Aardvark');
            expect(zeta.customName).toBe('Aardvark');
            expect(zeta.directoryName).toBe('zeta');
            const alpha = projects.find((p) => p.path === '/repo/alpha')!;
            expect(alpha.name).toBe('alpha');
            expect(alpha.customName).toBeUndefined();
            expect(alpha.managedSettings).toEqual({ defaultAgent: 'codex' });
        });
    });

    describe('module routing helpers', () => {
        it('resolves direct module tabs and returns null for hub defaults', () => {
            expect(resolveInitialProjectSettingsModule(undefined)).toBeNull();
            expect(resolveInitialProjectSettingsModule('')).toBeNull();
            expect(resolveInitialProjectSettingsModule('all')).toBeNull();
            expect(resolveInitialProjectSettingsModule('native')).toBeNull();
            expect(resolveInitialProjectSettingsModule('managed')).toBeNull();

            expect(resolveInitialProjectSettingsModule('memory')).toBe('memory');
            expect(resolveInitialProjectSettingsModule('instructions')).toBe('instructions');
            expect(resolveInitialProjectSettingsModule('permissions')).toBe('permissions');
            expect(resolveInitialProjectSettingsModule('skills')).toBe('skills');
            expect(resolveInitialProjectSettingsModule('defaults')).toBe('defaults');
            expect(resolveInitialProjectSettingsModule('mcp')).toBe('mcp');
            expect(resolveInitialProjectSettingsModule(' env ')).toBe('env');
        });

        it('resolves wide fallback modules and classifies native vs managed modules', () => {
            expect(resolveWideFallbackModule(undefined)).toBe('memory');
            expect(resolveWideFallbackModule('native')).toBe('memory');
            expect(resolveWideFallbackModule('managed')).toBe('defaults');
            expect(resolveWideFallbackModule('mcp')).toBe('mcp');

            expect(isProjectSettingsModuleId('permissions')).toBe(true);
            expect(isProjectSettingsModuleId('unknown')).toBe(false);
            expect(isNativeProjectSettingsModule('memory')).toBe(true);
            expect(isNativeProjectSettingsModule('skills')).toBe(true);
            expect(isNativeProjectSettingsModule('defaults')).toBe(false);
            expect(isNativeProjectSettingsModule('env')).toBe(false);
        });

        it('builds dedicated module sub-route hrefs', () => {
            expect(buildProjectSettingsModuleHref('memory', ' m1 ', '/Users/alice/app/')).toBe(
                '/project/memory?machineId=m1&path=%2FUsers%2Falice%2Fapp',
            );
            expect(buildProjectSettingsModuleHref('env', 'm1', '/repo')).toBe(
                '/project/env?machineId=m1&path=%2Frepo',
            );
        });
    });

    describe('Claude memory filename dedupe & preview', () => {
        it('hides MEMORY.md index and redundant filenames while keeping genuinely distinct ones', () => {
            expect(shouldShowMemoryFilename('MEMORY', 'MEMORY.md', { isIndex: true })).toBe(false);
            expect(shouldShowMemoryFilename('Project Index', 'MEMORY.md')).toBe(false);

            // Same ignoring case, spaces, '-', '_'
            expect(shouldShowMemoryFilename('Always run typecheck', 'always_run_typecheck.md')).toBe(false);
            expect(shouldShowMemoryFilename('API-Guidelines', 'api guidelines.md')).toBe(false);

            // Same after stripping leading memoryType prefix
            expect(
                shouldShowMemoryFilename('Always run typecheck', 'feedback_always_run_typecheck.md', {
                    memoryType: 'feedback',
                }),
            ).toBe(false);

            // Distinct filename is shown
            expect(
                shouldShowMemoryFilename('提交前检查', 'feedback_m1a2b3.md', {
                    memoryType: 'feedback',
                }),
            ).toBe(true);
            expect(shouldShowMemoryFilename('Deployment checklist', 'ops_notes.md')).toBe(true);
        });

        it('extracts description first or falls back to clean first body paragraph', () => {
            expect(extractMemoryPreview('Keep imports sorted', '# Heading\n\nBody text')).toBe(
                'Keep imports sorted',
            );
            expect(
                extractMemoryPreview(
                    undefined,
                    '---\nname: Typecheck\ntype: feedback\n---\n\n# Typecheck\n\nAlways run yarn typecheck before pushing.\n\nSecond paragraph.',
                    'Typecheck',
                ),
            ).toBe('Always run yarn typecheck before pushing.');
        });
    });

    describe('installed agent smart visibility', () => {
        it('treats missing or empty agentClis as unknown (null)', () => {
            expect(getInstalledMachineAgents(undefined)).toBeNull();
            expect(getInstalledMachineAgents([])).toBeNull();
            expect(getInstalledMachineAgents([{ agent: 'unknown-cli' }])).toBeNull();

            const set = getInstalledMachineAgents([
                { agent: 'codex' },
                { agent: 'qodercn' },
            ]);
            expect(set).not.toBeNull();
            expect(set?.has('codex')).toBe(true);
            expect(set?.has('qodercn')).toBe(true);
            expect(set?.has('claude')).toBe(false);
        });

        it('shows Claude memory only when agentClis unknown, claude installed, or memories exist', () => {
            const emptySnapshot: ProjectConfigInspectResponse = {
                directory: '/repo',
                inspectedAt: 1,
                claudeMemories: {
                    memoryDir: '/home/.claude/projects/repo/memory',
                    encodedProjectId: 'repo',
                    indexExists: false,
                    indexLineCount: 0,
                    indexLineLimit: 200,
                    files: [],
                },
                instructionFiles: [],
                trustStates: [],
                permissionRules: [],
                repoMcpConfigs: [],
                skills: [],
            };
            const nonEmptySnapshot: ProjectConfigInspectResponse = {
                ...emptySnapshot,
                claudeMemories: {
                    ...emptySnapshot.claudeMemories,
                    files: [
                        {
                            filename: 'note.md',
                            name: 'note',
                            title: 'Note',
                            content: 'hello',
                            updatedAt: 1,
                            isIndex: false,
                        },
                    ],
                },
            };

            expect(shouldShowClaudeMemoryModule(null, emptySnapshot)).toBe(true);
            expect(shouldShowClaudeMemoryModule(new Set(['claude']), emptySnapshot)).toBe(true);
            expect(shouldShowClaudeMemoryModule(new Set(['codex']), emptySnapshot)).toBe(false);
            expect(shouldShowClaudeMemoryModule(new Set(['codex']), nonEmptySnapshot)).toBe(true);
        });

        it('filters creatable instruction templates by installed agents (including qodercn -> qoder)', () => {
            const files: ProjectInstructionFile[] = [
                { relativePath: 'CLAUDE.md', exists: true, agents: ['claude'] },
                { relativePath: 'CLAUDE.local.md', exists: false, agents: ['claude'] },
                { relativePath: 'AGENTS.md', exists: false, agents: ['codex', 'qoder', 'antigravity', 'deepseek'] },
                { relativePath: 'GEMINI.md', exists: false, agents: ['gemini', 'antigravity'] },
            ];

            expect(filterCreatableInstructionFiles(files, null).map((f) => f.relativePath)).toEqual([
                'CLAUDE.local.md',
                'AGENTS.md',
                'GEMINI.md',
            ]);
            expect(filterCreatableInstructionFiles(files, new Set(['codex'])).map((f) => f.relativePath)).toEqual([
                'AGENTS.md',
            ]);
            expect(filterCreatableInstructionFiles(files, new Set(['qodercn'])).map((f) => f.relativePath)).toEqual([
                'AGENTS.md',
            ]);
        });

        it('filters directory trust states to installed or already-configured agents', () => {
            const states: ProjectTrustState[] = [
                { agent: 'claude', status: 'unset', trusted: false, sourcePath: '~/.claude.json' },
                { agent: 'codex', status: 'unset', trusted: false, sourcePath: '~/.codex/config.toml' },
                { agent: 'gemini', status: 'trusted', trusted: true, sourcePath: '~/.gemini/trustedFolders.json' },
            ];

            expect(filterVisibleTrustStates(states, null).map((s) => s.agent)).toEqual([
                'claude',
                'codex',
                'gemini',
            ]);
            expect(filterVisibleTrustStates(states, new Set(['codex'])).map((s) => s.agent)).toEqual([
                'codex',
                'gemini',
            ]);
        });
    });
});
