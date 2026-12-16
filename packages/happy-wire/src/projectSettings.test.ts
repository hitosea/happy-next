import { describe, expect, it } from 'vitest';
import {
  CLAUDE_MEMORY_INDEX_LINE_LIMIT,
  normalizeProjectPath,
  normalizeProjectSettingsKey,
  parseProjectSettingsKey,
  PROJECT_CONFIG_INSPECT_RPC,
  PROJECT_CONFIG_MUTATE_RPC,
  ProjectConfigInspectRequestSchema,
  ProjectConfigInspectResponseSchema,
  ProjectConfigMutateRequestSchema,
  ProjectConfigMutateResponseSchema,
  ProjectManagedSettingsSchema,
  PROJECT_DISPLAY_NAME_MAX_LENGTH,
} from './projectSettings';

describe('projectSettings wire schemas and helpers', () => {
  it('normalizes project paths and keys across POSIX and Windows formats', () => {
    expect(normalizeProjectPath('/home/coder/repo///')).toBe('/home/coder/repo');
    expect(normalizeProjectPath('  /home/coder//workspaces/app/  ')).toBe('/home/coder/workspaces/app');
    expect(normalizeProjectPath('/')).toBe('/');
    expect(normalizeProjectPath('C:\\Users\\dev\\repo\\')).toBe('C:/Users/dev/repo');
    expect(normalizeProjectPath('C:\\')).toBe('C:/');
    expect(normalizeProjectPath('\\\\server\\share\\proj\\')).toBe('//server/share/proj');
    expect(normalizeProjectPath('   ')).toBe('');

    const key = normalizeProjectSettingsKey(' machine-1 ', '/home/coder/repo/');
    expect(key).toBe('machine-1:/home/coder/repo');
    expect(parseProjectSettingsKey(key)).toEqual({
      machineId: 'machine-1',
      path: '/home/coder/repo',
    });
    expect(parseProjectSettingsKey('machine-1:C:\\Users\\dev\\repo\\')).toEqual({
      machineId: 'machine-1',
      path: 'C:/Users/dev/repo',
    });
    expect(parseProjectSettingsKey('invalid-key')).toBeNull();
    expect(parseProjectSettingsKey(':missing-machine')).toBeNull();
  });

  it('validates ProjectManagedSettings payloads', () => {
    const parsed = ProjectManagedSettingsSchema.parse({
      defaultAgent: 'claude',
      defaultModelMode: 'claude-opus-4-6:high',
      defaultPermissionMode: 'acceptEdits',
      mcpOverrides: {
        context7: 'on',
        github: 'off',
        local: 'inherit',
      },
      envVars: [
        { key: 'NODE_ENV', value: 'development' },
        { key: 'API_KEY', value: 'secret-value', secret: true },
      ],
    });

    expect(parsed.defaultAgent).toBe('claude');
    expect(parsed.mcpOverrides?.context7).toBe('on');
    expect(parsed.envVars).toHaveLength(2);

    expect(
      ProjectManagedSettingsSchema.safeParse({
        mcpOverrides: { broken: 'invalid' },
      }).success,
    ).toBe(false);
  });

  it('validates the optional project displayName (trimmed, 1-64 chars)', () => {
    expect(ProjectManagedSettingsSchema.parse({ displayName: '  My App  ' }).displayName).toBe('My App');
    expect(ProjectManagedSettingsSchema.parse({}).displayName).toBeUndefined();
    expect(PROJECT_DISPLAY_NAME_MAX_LENGTH).toBe(64);
    expect(ProjectManagedSettingsSchema.safeParse({ displayName: 'x'.repeat(64) }).success).toBe(true);
    expect(ProjectManagedSettingsSchema.safeParse({ displayName: 'x'.repeat(65) }).success).toBe(false);
    expect(ProjectManagedSettingsSchema.safeParse({ displayName: '   ' }).success).toBe(false);
    expect(ProjectManagedSettingsSchema.safeParse({ displayName: '' }).success).toBe(false);
  });

  it('exports expected RPC names and validates inspect/mutate payloads', () => {
    expect(PROJECT_CONFIG_INSPECT_RPC).toBe('project-config-inspect');
    expect(PROJECT_CONFIG_MUTATE_RPC).toBe('project-config-mutate');
    expect(CLAUDE_MEMORY_INDEX_LINE_LIMIT).toBe(200);

    expect(ProjectConfigInspectRequestSchema.parse({ directory: ' /tmp/proj ' })).toEqual({
      directory: '/tmp/proj',
    });

    const snapshot = ProjectConfigInspectResponseSchema.parse({
      directory: '/tmp/proj',
      inspectedAt: 1700000000000,
      claudeMemories: {
        memoryDir: '/home/user/.claude/projects/-tmp-proj/memory',
        encodedProjectId: '-tmp-proj',
        indexExists: true,
        indexLineCount: 2,
        indexLineLimit: 200,
        files: [
          {
            filename: 'MEMORY.md',
            name: 'MEMORY',
            title: 'MEMORY',
            content: '- [note](note.md)\n',
            updatedAt: 1700000000000,
            isIndex: true,
          },
        ],
      },
      instructionFiles: [
        {
          relativePath: 'CLAUDE.md',
          exists: true,
          agents: ['claude'],
          content: '# Project\n',
          updatedAt: 1700000000000,
        },
      ],
      trustStates: [
        {
          agent: 'claude',
          status: 'trusted',
          trusted: true,
          sourcePath: '/home/user/.claude.json',
          rawValue: true,
        },
      ],
      permissionRules: [
        {
          agent: 'claude',
          sourceFile: '.claude/settings.local.json',
          decision: 'allow',
          rule: 'Bash(git status:*)',
          editable: true,
        },
      ],
      repoMcpConfigs: [
        {
          relativePath: '.mcp.json',
          agents: ['claude'],
          servers: [{ name: 'github', transport: 'stdio', command: 'npx' }],
        },
      ],
      skills: [
        {
          name: 'deploy',
          description: 'Deploy app',
          relativePath: '.claude/skills/deploy/SKILL.md',
          sourceDir: '.claude/skills',
          agents: ['claude', 'qoder'],
        },
      ],
    });

    const mutateReq = ProjectConfigMutateRequestSchema.parse({
      directory: '/tmp/proj',
      action: {
        type: 'trustSet',
        agent: 'codex',
        trusted: true,
      },
    });
    expect(mutateReq.action.type).toBe('trustSet');

    const okRes = ProjectConfigMutateResponseSchema.parse({
      ok: true,
      changed: true,
      snapshot,
    });
    expect(okRes.ok).toBe(true);

    const errRes = ProjectConfigMutateResponseSchema.parse({
      ok: false,
      code: 'path_violation',
      error: 'Path escapes project directory',
    });
    expect(errRes.ok).toBe(false);
  });
});
