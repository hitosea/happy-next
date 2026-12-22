import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAUDE_MEMORY_INDEX_LINE_LIMIT,
  PROJECT_CONFIG_INSPECT_RPC,
  PROJECT_CONFIG_MUTATE_RPC,
  ProjectConfigInspectResponseSchema,
  ProjectConfigMutateResponseSchema,
} from 'happy-wire';
import { ApiMachineClient } from '@/api/apiMachine';
import { getProjectPath } from '@/claude/utils/path';
import {
  encodeClaudeProjectId,
  inspectProjectConfig,
  mutateProjectConfig,
  type ProjectConfigHostOptions,
} from './projectConfig';

describe('projectConfig inspect & mutate', () => {
  let rootTmp: string;
  let fakeHome: string;
  let projectDir: string;
  let outsideDir: string;
  let hostOpts: ProjectConfigHostOptions;

  beforeEach(() => {
    rootTmp = mkdtempSync(join(tmpdir(), 'happy-project-config-'));
    fakeHome = join(rootTmp, 'home');
    projectDir = join(rootTmp, 'workspaces', 'my.project_1');
    outsideDir = join(rootTmp, 'outside');
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    hostOpts = {
      homeDir: fakeHome,
      env: {},
    };
  });

  afterEach(() => {
    rmSync(rootTmp, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  describe('Claude project path encoding', () => {
    it('matches getProjectPath encoding rules for slashes, dots, and underscores', () => {
      const prevClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
      try {
        process.env.CLAUDE_CONFIG_DIR = join(fakeHome, '.claude');
        const encoded = encodeClaudeProjectId(projectDir);
        const expectedFromClaudeHelper = getProjectPath(projectDir);
        expect(expectedFromClaudeHelper).toBe(join(fakeHome, '.claude', 'projects', encoded));
        expect(encoded).not.toContain('/');
        expect(encoded).not.toContain('.');
        expect(encoded).not.toContain('_');
      } finally {
        if (prevClaudeConfigDir === undefined) {
          delete process.env.CLAUDE_CONFIG_DIR;
        } else {
          process.env.CLAUDE_CONFIG_DIR = prevClaudeConfigDir;
        }
      }
    });

    it('respects CLAUDE_CONFIG_DIR override', () => {
      const customClaudeDir = join(rootTmp, 'custom-claude');
      const snapshot = inspectProjectConfig(projectDir, {
        homeDir: fakeHome,
        env: { CLAUDE_CONFIG_DIR: customClaudeDir },
      });
      expect(snapshot.claudeMemories.memoryDir).toBe(
        join(customClaudeDir, 'projects', encodeClaudeProjectId(projectDir), 'memory'),
      );
    });
  });

  describe('Claude memories CRUD & MEMORY.md index sync', () => {
    it('adds, updates, inspects, and deletes memories while keeping MEMORY.md synchronized', () => {
      const initial = inspectProjectConfig(projectDir, hostOpts);
      expect(initial.claudeMemories.indexExists).toBe(false);
      expect(initial.claudeMemories.indexLineCount).toBe(0);
      expect(initial.claudeMemories.indexLineLimit).toBe(CLAUDE_MEMORY_INDEX_LINE_LIMIT);
      expect(initial.claudeMemories.files).toEqual([]);

      // Add first memory
      const add1 = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryAdd',
          filename: 'note.md',
          name: 'Release Rule',
          description: 'Always run build before tests',
          memoryType: 'feedback',
          content: 'Run yarn build in happy-wire after edits.\n',
        },
        hostOpts,
      );
      expect(add1.ok).toBe(true);
      if (!add1.ok) return;

      expect(add1.snapshot.claudeMemories.indexExists).toBe(true);
      expect(add1.snapshot.claudeMemories.indexLineCount).toBe(1);
      expect(add1.snapshot.claudeMemories.files.map((f) => f.filename)).toEqual(['MEMORY.md', 'note.md']);

      const indexFile = add1.snapshot.claudeMemories.files[0];
      expect(indexFile.isIndex).toBe(true);
      expect(indexFile.content).toContain('- [Release Rule](note.md) — Always run build before tests');

      const noteFile = add1.snapshot.claudeMemories.files[1];
      expect(noteFile.isIndex).toBe(false);
      expect(noteFile.name).toBe('Release Rule');
      expect(noteFile.description).toBe('Always run build before tests');
      expect(noteFile.type).toBe('feedback');
      expect(noteFile.content).toContain('Run yarn build in happy-wire after edits.');

      // Add second memory whose filename ends with "note.md" to test exact link removal
      const add2 = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryAdd',
          filename: 'my_note.md',
          name: 'Other Note',
          description: 'Keep this entry',
          memoryType: 'project',
          content: '# Other Note\n\nStill relevant.\n',
        },
        hostOpts,
      );
      expect(add2.ok).toBe(true);
      if (!add2.ok) return;
      expect(add2.snapshot.claudeMemories.indexLineCount).toBe(2);

      // Duplicate add is rejected
      const dupAdd = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryAdd',
          filename: 'note.md',
          content: 'duplicate',
        },
        hostOpts,
      );
      expect(dupAdd).toMatchObject({ ok: false, code: 'already_exists' });

      // Update existing memory
      const upd = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryUpdate',
          filename: 'note.md',
          content: '---\nname: Release Rule v2\ndescription: Updated desc\ntype: feedback\n---\n\nUpdated body.\n',
        },
        hostOpts,
      );
      expect(upd.ok).toBe(true);
      if (!upd.ok) return;
      const updatedNote = upd.snapshot.claudeMemories.files.find((f) => f.filename === 'note.md');
      expect(updatedNote?.name).toBe('Release Rule v2');
      expect(updatedNote?.description).toBe('Updated desc');
      expect(updatedNote?.content).toContain('Updated body.');

      // Update MEMORY.md directly
      const updIndex = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryUpdate',
          filename: 'MEMORY.md',
          content: '# Memory Index\n- [Release Rule](note.md) — old\n- [Other Note](./my_note.md) — keep\n',
        },
        hostOpts,
      );
      expect(updIndex.ok).toBe(true);
      if (!updIndex.ok) return;
      expect(updIndex.snapshot.claudeMemories.indexLineCount).toBe(3);

      // Delete note.md — removes only note.md line, preserves my_note.md line
      const del = mutateProjectConfig(
        projectDir,
        {
          type: 'claudeMemoryDelete',
          filename: 'note.md',
        },
        hostOpts,
      );
      expect(del.ok).toBe(true);
      if (!del.ok) return;
      expect(del.snapshot.claudeMemories.files.map((f) => f.filename)).toEqual(['MEMORY.md', 'my_note.md']);
      const nextIndex = del.snapshot.claudeMemories.files.find((f) => f.isIndex);
      expect(nextIndex?.content).not.toContain('(note.md)');
      expect(nextIndex?.content).toContain('./my_note.md');
      expect(del.snapshot.claudeMemories.indexLineCount).toBe(2);
    });

    it('rejects memory path traversal, deleting MEMORY.md, and symlink memory files', () => {
      const badTraverse = mutateProjectConfig(
        projectDir,
        { type: 'claudeMemoryAdd', filename: '../escape.md', content: 'evil' },
        hostOpts,
      );
      expect(badTraverse).toMatchObject({ ok: false, code: 'path_violation' });

      const badDeleteIndex = mutateProjectConfig(
        projectDir,
        { type: 'claudeMemoryDelete', filename: 'MEMORY.md' },
        hostOpts,
      );
      expect(badDeleteIndex).toMatchObject({ ok: false, code: 'invalid_request' });

      // Place a symlink inside memoryDir pointing outside
      const memoryDir = join(fakeHome, '.claude', 'projects', encodeClaudeProjectId(projectDir), 'memory');
      mkdirSync(memoryDir, { recursive: true });
      const outsideSecret = join(outsideDir, 'secret.md');
      writeFileSync(outsideSecret, 'original secret', 'utf8');
      symlinkSync(outsideSecret, join(memoryDir, 'linked.md'));

      const symUpdate = mutateProjectConfig(
        projectDir,
        { type: 'claudeMemoryUpdate', filename: 'linked.md', content: 'overwritten' },
        hostOpts,
      );
      expect(symUpdate).toMatchObject({ ok: false, code: 'symlink_not_allowed' });
      expect(readFileSync(outsideSecret, 'utf8')).toBe('original secret');

      const symDelete = mutateProjectConfig(
        projectDir,
        { type: 'claudeMemoryDelete', filename: 'linked.md' },
        hostOpts,
      );
      expect(symDelete).toMatchObject({ ok: false, code: 'symlink_not_allowed' });
      expect(readFileSync(outsideSecret, 'utf8')).toBe('original secret');
    });
  });

  describe('Instruction files, symlinks, and boundary protection', () => {
    it('inspects root and rule instruction files and hides content for symlinks', () => {
      writeFileSync(join(projectDir, 'CLAUDE.md'), '# Claude Instructions\n', 'utf8');
      symlinkSync('CLAUDE.md', join(projectDir, 'AGENTS.md'));
      mkdirSync(join(projectDir, '.claude', 'rules'), { recursive: true });
      mkdirSync(join(projectDir, '.agents', 'rules'), { recursive: true });
      mkdirSync(join(projectDir, '.qoder', 'rules'), { recursive: true });
      writeFileSync(join(projectDir, '.claude', 'rules', 'style.md'), '# Style\n', 'utf8');
      writeFileSync(join(projectDir, '.agents', 'rules', 'testing.md'), '# Testing\n', 'utf8');
      writeFileSync(join(projectDir, '.qoder', 'rules', 'qoder.md'), '# Qoder\n', 'utf8');

      const snapshot = inspectProjectConfig(projectDir, hostOpts);
      const byPath = new Map(snapshot.instructionFiles.map((f) => [f.relativePath, f]));

      expect(byPath.get('CLAUDE.md')).toMatchObject({
        exists: true,
        agents: ['claude'],
        content: '# Claude Instructions\n',
      });
      expect(byPath.get('CLAUDE.md')?.symlinkTo).toBeUndefined();

      expect(byPath.get('AGENTS.md')).toMatchObject({
        exists: true,
        symlinkTo: 'CLAUDE.md',
      });
      expect(byPath.get('AGENTS.md')?.content).toBeUndefined();

      expect(byPath.get('CLAUDE.local.md')).toMatchObject({ exists: false });
      expect(byPath.get('AGENTS.override.md')).toMatchObject({ exists: false });
      expect(byPath.get('GEMINI.md')).toMatchObject({ exists: false });

      expect(byPath.get('.claude/rules/style.md')).toMatchObject({
        exists: true,
        agents: ['claude'],
        content: '# Style\n',
      });
      expect(byPath.get('.agents/rules/testing.md')).toMatchObject({
        exists: true,
        content: '# Testing\n',
      });
      expect(byPath.get('.qoder/rules/qoder.md')).toMatchObject({
        exists: true,
        agents: ['qoder'],
        content: '# Qoder\n',
      });
    });

    it('saves whitelisted instruction files and blocks traversal, non-whitelist, and symlink escapes', () => {
      // Valid root and rule saves
      const saveRoot = mutateProjectConfig(
        projectDir,
        { type: 'instructionSave', relativePath: 'GEMINI.md', content: '# Gemini Guide\n' },
        hostOpts,
      );
      expect(saveRoot.ok).toBe(true);
      expect(readFileSync(join(projectDir, 'GEMINI.md'), 'utf8')).toBe('# Gemini Guide\n');

      const saveRule = mutateProjectConfig(
        projectDir,
        { type: 'instructionSave', relativePath: '.claude/rules/api.md', content: '# API Rules\n' },
        hostOpts,
      );
      expect(saveRule.ok).toBe(true);
      expect(readFileSync(join(projectDir, '.claude', 'rules', 'api.md'), 'utf8')).toBe('# API Rules\n');

      // Path traversal & non-whitelisted files
      for (const badPath of [
        '../CLAUDE.md',
        '/etc/passwd',
        'README.md',
        '.claude/rules/../../outside.md',
        '.claude/rules/not-markdown.txt',
        '.claude\\rules\\win.md',
      ]) {
        const res = mutateProjectConfig(
          projectDir,
          { type: 'instructionSave', relativePath: badPath, content: 'pwned' },
          hostOpts,
        );
        expect(res).toMatchObject({ ok: false, code: 'path_violation' });
      }

      // Symlinked target file pointing outside project
      const outsideTarget = join(outsideDir, 'outside.md');
      writeFileSync(outsideTarget, 'untouched', 'utf8');
      symlinkSync(outsideTarget, join(projectDir, 'CLAUDE.local.md'));

      const saveSymTarget = mutateProjectConfig(
        projectDir,
        { type: 'instructionSave', relativePath: 'CLAUDE.local.md', content: 'pwned' },
        hostOpts,
      );
      expect(saveSymTarget).toMatchObject({ ok: false, code: 'symlink_not_allowed' });
      expect(readFileSync(outsideTarget, 'utf8')).toBe('untouched');

      // Symlinked ancestor directory (.agents/rules -> outsideDir)
      mkdirSync(join(projectDir, '.agents'), { recursive: true });
      symlinkSync(outsideDir, join(projectDir, '.agents', 'rules'));

      const saveSymDir = mutateProjectConfig(
        projectDir,
        { type: 'instructionSave', relativePath: '.agents/rules/escape.md', content: 'pwned' },
        hostOpts,
      );
      expect(saveSymDir).toMatchObject({ ok: false, code: 'symlink_not_allowed' });
    });
  });

  describe('Trust states across Claude, Codex, and Gemini', () => {
    it('toggles trust states while preserving all unrelated config fields and comments', () => {
      // Seed unrelated config data in all 3 agent config files
      writeFileSync(
        join(fakeHome, '.claude.json'),
        JSON.stringify(
          {
            numStartups: 42,
            projects: {
              '/other/project': { hasTrustDialogAccepted: true },
              [projectDir]: { allowedTools: ['Read'] },
            },
          },
          null,
          2,
        ),
        'utf8',
      );

      mkdirSync(join(fakeHome, '.codex'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.codex', 'config.toml'),
        [
          '# Global Codex settings',
          'model = "gpt-5.4"',
          '',
          '[projects."/other/project"]',
          'trust_level = "trusted"',
          '',
          '[mcp_servers.docs]',
          'url = "https://docs.example.com/mcp"',
          '',
        ].join('\n'),
        'utf8',
      );

      mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.gemini', 'trustedFolders.json'),
        JSON.stringify({ '/other/project': 'TRUST_FOLDER' }, null, 2),
        'utf8',
      );

      const initial = inspectProjectConfig(projectDir, hostOpts);
      expect(initial.trustStates.map((t) => [t.agent, t.status, t.trusted])).toEqual([
        ['claude', 'unset', false],
        ['codex', 'unset', false],
        ['gemini', 'unset', false],
      ]);

      // Enable trust on all 3
      for (const agent of ['claude', 'codex', 'gemini'] as const) {
        const res = mutateProjectConfig(
          projectDir,
          { type: 'trustSet', agent, trusted: true },
          hostOpts,
        );
        expect(res.ok).toBe(true);
      }

      const afterTrust = inspectProjectConfig(projectDir, hostOpts);
      expect(afterTrust.trustStates.map((t) => [t.agent, t.status, t.trusted])).toEqual([
        ['claude', 'trusted', true],
        ['codex', 'trusted', true],
        ['gemini', 'trusted', true],
      ]);

      // Disable trust on all 3
      for (const agent of ['claude', 'codex', 'gemini'] as const) {
        const res = mutateProjectConfig(
          projectDir,
          { type: 'trustSet', agent, trusted: false },
          hostOpts,
        );
        expect(res.ok).toBe(true);
      }

      const afterUntrust = inspectProjectConfig(projectDir, hostOpts);
      expect(afterUntrust.trustStates.map((t) => [t.agent, t.status, t.trusted])).toEqual([
        ['claude', 'untrusted', false],
        ['codex', 'untrusted', false],
        ['gemini', 'untrusted', false],
      ]);

      // Verify unrelated fields/comments/sections were preserved verbatim
      const claudeJson = JSON.parse(readFileSync(join(fakeHome, '.claude.json'), 'utf8'));
      expect(claudeJson.numStartups).toBe(42);
      expect(claudeJson.projects['/other/project']).toEqual({ hasTrustDialogAccepted: true });
      expect(claudeJson.projects[projectDir]).toEqual({
        allowedTools: ['Read'],
        hasTrustDialogAccepted: false,
      });

      const codexToml = readFileSync(join(fakeHome, '.codex', 'config.toml'), 'utf8');
      expect(codexToml).toContain('# Global Codex settings');
      expect(codexToml).toContain('model = "gpt-5.4"');
      expect(codexToml).toContain('[projects."/other/project"]\ntrust_level = "trusted"');
      expect(codexToml).toContain('[mcp_servers.docs]\nurl = "https://docs.example.com/mcp"');
      expect(codexToml).toContain(`[projects."${projectDir}"]`);
      expect(codexToml).toContain('trust_level = "untrusted"');

      const geminiJson = JSON.parse(readFileSync(join(fakeHome, '.gemini', 'trustedFolders.json'), 'utf8'));
      expect(geminiJson['/other/project']).toBe('TRUST_FOLDER');
      expect(geminiJson[projectDir]).toBe('DO_NOT_TRUST');
    });

    it('detects Gemini TRUST_PARENT inheritance from parent directories', () => {
      mkdirSync(join(fakeHome, '.gemini'), { recursive: true });
      writeFileSync(
        join(fakeHome, '.gemini', 'trustedFolders.json'),
        JSON.stringify({ [join(rootTmp, 'workspaces')]: 'TRUST_PARENT' }),
        'utf8',
      );

      const snapshot = inspectProjectConfig(projectDir, hostOpts);
      const gemini = snapshot.trustStates.find((t) => t.agent === 'gemini');
      expect(gemini).toMatchObject({
        agent: 'gemini',
        status: 'trusted',
        trusted: true,
        rawValue: 'TRUST_PARENT',
        matchedPath: join(rootTmp, 'workspaces'),
      });
    });
  });

  describe('Permission rules inspect & removal', () => {
    it('reads allow/deny/ask rules from Claude and Qoder settings and removes rules from local files only', () => {
      mkdirSync(join(projectDir, '.claude'), { recursive: true });
      mkdirSync(join(projectDir, '.qoder'), { recursive: true });

      writeFileSync(
        join(projectDir, '.claude', 'settings.local.json'),
        JSON.stringify(
          {
            env: { KEEP_ME: '1' },
            permissions: {
              allow: ['Bash(git status:*)', 'Bash(yarn test:*)'],
              deny: ['Read(.env)'],
              ask: ['Bash(rm:*)'],
            },
          },
          null,
          2,
        ),
        'utf8',
      );
      writeFileSync(
        join(projectDir, '.claude', 'settings.json'),
        JSON.stringify({ permissions: { allow: ['Read'] } }),
        'utf8',
      );
      writeFileSync(
        join(projectDir, '.qoder', 'settings.local.json'),
        JSON.stringify({ permissions: { deny: ['Bash(curl:*)'] } }),
        'utf8',
      );
      writeFileSync(
        join(projectDir, '.qoder', 'settings.json'),
        JSON.stringify({ permissions: { ask: ['WebFetch'] } }),
        'utf8',
      );

      const initial = inspectProjectConfig(projectDir, hostOpts);
      expect(initial.permissionRules).toEqual([
        { agent: 'claude', sourceFile: '.claude/settings.local.json', decision: 'allow', rule: 'Bash(git status:*)', editable: true },
        { agent: 'claude', sourceFile: '.claude/settings.local.json', decision: 'allow', rule: 'Bash(yarn test:*)', editable: true },
        { agent: 'claude', sourceFile: '.claude/settings.local.json', decision: 'deny', rule: 'Read(.env)', editable: true },
        { agent: 'claude', sourceFile: '.claude/settings.local.json', decision: 'ask', rule: 'Bash(rm:*)', editable: true },
        { agent: 'claude', sourceFile: '.claude/settings.json', decision: 'allow', rule: 'Read', editable: false },
        { agent: 'qoder', sourceFile: '.qoder/settings.local.json', decision: 'deny', rule: 'Bash(curl:*)', editable: true },
        { agent: 'qoder', sourceFile: '.qoder/settings.json', decision: 'ask', rule: 'WebFetch', editable: false },
      ]);

      // Remove a Claude local allow rule
      const rem1 = mutateProjectConfig(
        projectDir,
        {
          type: 'permissionRuleRemove',
          sourceFile: '.claude/settings.local.json',
          decision: 'allow',
          rule: 'Bash(git status:*)',
        },
        hostOpts,
      );
      expect(rem1.ok).toBe(true);
      if (!rem1.ok) return;
      expect(rem1.changed).toBe(true);
      expect(rem1.snapshot.permissionRules.some((r) => r.rule === 'Bash(git status:*)')).toBe(false);
      expect(rem1.snapshot.permissionRules.some((r) => r.rule === 'Bash(yarn test:*)')).toBe(true);

      // Unrelated field preserved
      const claudeLocal = JSON.parse(readFileSync(join(projectDir, '.claude', 'settings.local.json'), 'utf8'));
      expect(claudeLocal.env).toEqual({ KEEP_ME: '1' });

      // Remove a Qoder local deny rule
      const rem2 = mutateProjectConfig(
        projectDir,
        {
          type: 'permissionRuleRemove',
          sourceFile: '.qoder/settings.local.json',
          decision: 'deny',
          rule: 'Bash(curl:*)',
        },
        hostOpts,
      );
      expect(rem2.ok).toBe(true);
      if (!rem2.ok) return;
      expect(rem2.changed).toBe(true);
      expect(rem2.snapshot.permissionRules.some((r) => r.sourceFile === '.qoder/settings.local.json')).toBe(false);

      // Attempting to remove from non-editable settings.json fails
      const remForbidden = mutateProjectConfig(
        projectDir,
        {
          type: 'permissionRuleRemove',
          sourceFile: '.claude/settings.json' as any,
          decision: 'allow',
          rule: 'Read',
        },
        hostOpts,
      );
      expect(remForbidden).toMatchObject({ ok: false, code: 'path_violation' });
    });
  });

  describe('Repo MCP configs & Repo skills scanning', () => {
    it('scans repo MCP configs across .mcp.json, .gemini, .qoder, and .codex without leaking secrets', () => {
      writeFileSync(
        join(projectDir, '.mcp.json'),
        JSON.stringify({
          mcpServers: {
            github: {
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-github'],
              env: { GITHUB_TOKEN: 'super-secret-token' },
            },
            remote: {
              type: 'http',
              url: 'https://mcp.example.com',
              headers: { Authorization: 'Bearer secret' },
            },
          },
        }),
        'utf8',
      );

      mkdirSync(join(projectDir, '.gemini'), { recursive: true });
      writeFileSync(
        join(projectDir, '.gemini', 'settings.json'),
        JSON.stringify({
          mcpServers: {
            events: { url: 'https://events.example.com/sse' },
          },
        }),
        'utf8',
      );

      mkdirSync(join(projectDir, '.qoder'), { recursive: true });
      writeFileSync(
        join(projectDir, '.qoder', 'settings.json'),
        JSON.stringify({
          mcpServers: {
            localTool: { command: 'node', disabled: true },
          },
        }),
        'utf8',
      );

      mkdirSync(join(projectDir, '.codex'), { recursive: true });
      writeFileSync(
        join(projectDir, '.codex', 'config.toml'),
        [
          '[mcp_servers.context7]',
          'command = "npx"',
          'args = ["-y", "@upstash/context7-mcp"]',
          '',
          '[mcp_servers.context7.env]',
          'API_KEY = "do-not-expose"',
          '',
          '[mcp_servers."remote-http"]',
          'url = "https://codex.example.com/mcp"',
          'enabled = false',
        ].join('\n'),
        'utf8',
      );

      const snapshot = inspectProjectConfig(projectDir, hostOpts);
      const serialized = JSON.stringify(snapshot.repoMcpConfigs);
      expect(serialized).not.toContain('super-secret-token');
      expect(serialized).not.toContain('Bearer secret');
      expect(serialized).not.toContain('do-not-expose');

      expect(snapshot.repoMcpConfigs).toEqual([
        {
          relativePath: '.mcp.json',
          agents: ['claude'],
          servers: [
            { name: 'github', transport: 'stdio', command: 'npx' },
            { name: 'remote', transport: 'http', url: 'https://mcp.example.com' },
          ],
        },
        {
          relativePath: '.codex/config.toml',
          agents: ['codex'],
          servers: [
            { name: 'context7', transport: 'stdio', command: 'npx' },
            { name: 'remote-http', transport: 'http', url: 'https://codex.example.com/mcp', disabled: true },
          ],
        },
        {
          relativePath: '.qoder/settings.json',
          agents: ['qoder'],
          servers: [
            { name: 'localTool', transport: 'stdio', command: 'node', disabled: true },
          ],
        },
        {
          relativePath: '.gemini/settings.json',
          agents: ['gemini'],
          servers: [
            { name: 'events', transport: 'sse', url: 'https://events.example.com/sse' },
          ],
        },
      ]);
    });

    it('scans repo-level skills across all supported agent directories and deduplicates symlinked skills', () => {
      const deployDir = join(projectDir, '.claude', 'skills', 'deploy');
      mkdirSync(deployDir, { recursive: true });
      writeFileSync(
        join(deployDir, 'SKILL.md'),
        '---\nname: deploy-app\ndescription: Deploy   the   service\n---\n# Deploy\n',
        'utf8',
      );

      // Symlink same skill into .agents/skills to verify deduplication & merged agents
      mkdirSync(join(projectDir, '.agents', 'skills'), { recursive: true });
      symlinkSync(deployDir, join(projectDir, '.agents', 'skills', 'deploy'));

      const agySkillDir = join(projectDir, '.agent', 'skills', 'agy-flow');
      mkdirSync(agySkillDir, { recursive: true });
      writeFileSync(join(agySkillDir, 'SKILL.md'), '# AGY Flow\n', 'utf8');

      const dshSkillDir = join(projectDir, '.dsh', 'skills', 'dsh-review');
      mkdirSync(dshSkillDir, { recursive: true });
      writeFileSync(
        join(dshSkillDir, 'SKILL.md'),
        '---\nname: dsh-review\ndescription: DeepSeek review helper\n---\n',
        'utf8',
      );

      const qoderSkillDir = join(projectDir, '.qoder', 'skills', 'lint-fix');
      mkdirSync(qoderSkillDir, { recursive: true });
      writeFileSync(join(qoderSkillDir, 'SKILL.md'), '# Lint Fix\n', 'utf8');

      const geminiSkillDir = join(projectDir, '.gemini', 'skills', 'audit');
      mkdirSync(geminiSkillDir, { recursive: true });
      writeFileSync(
        join(geminiSkillDir, 'SKILL.md'),
        '---\nname: security-audit\ndescription: Audit repository\n---\n',
        'utf8',
      );

      const snapshot = inspectProjectConfig(projectDir, hostOpts);
      expect(snapshot.skills).toEqual([
        {
          name: 'agy-flow',
          relativePath: '.agent/skills/agy-flow/SKILL.md',
          sourceDir: '.agent/skills',
          agents: ['antigravity'],
        },
        {
          name: 'deploy-app',
          description: 'Deploy the service',
          relativePath: '.claude/skills/deploy/SKILL.md',
          sourceDir: '.claude/skills',
          agents: ['claude', 'codex', 'antigravity', 'deepseek', 'qoder', 'gemini'],
        },
        {
          name: 'dsh-review',
          description: 'DeepSeek review helper',
          relativePath: '.dsh/skills/dsh-review/SKILL.md',
          sourceDir: '.dsh/skills',
          agents: ['deepseek'],
        },
        {
          name: 'lint-fix',
          relativePath: '.qoder/skills/lint-fix/SKILL.md',
          sourceDir: '.qoder/skills',
          agents: ['qoder'],
        },
        {
          name: 'security-audit',
          description: 'Audit repository',
          relativePath: '.gemini/skills/audit/SKILL.md',
          sourceDir: '.gemini/skills',
          agents: ['gemini'],
        },
      ]);
    });
  });

  describe('ApiMachineClient RPC registration & spawn env hardening', () => {
    let prevClaudeDir: string | undefined;
    let prevCodexHome: string | undefined;
    let prevGeminiHome: string | undefined;

    beforeEach(() => {
      prevClaudeDir = process.env.CLAUDE_CONFIG_DIR;
      prevCodexHome = process.env.CODEX_HOME;
      prevGeminiHome = process.env.GEMINI_CLI_HOME;
      process.env.CLAUDE_CONFIG_DIR = join(fakeHome, '.claude');
      process.env.CODEX_HOME = join(fakeHome, '.codex');
      process.env.GEMINI_CLI_HOME = fakeHome;
    });

    afterEach(() => {
      if (prevClaudeDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaudeDir;
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      if (prevGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
      else process.env.GEMINI_CLI_HOME = prevGeminiHome;
    });

    function createMachine(spawnSession = vi.fn(async () => ({ type: 'success' as const, sessionId: 'sess-1' }))) {
      const machineClient = new ApiMachineClient('fake-token', {
        id: 'machine-1',
        encryptionKey: new Uint8Array(32).fill(3),
        encryptionVariant: 'dataKey',
        metadata: { host: 'testbox', platform: 'linux', happyCliVersion: '0.0.0', happyHomeDir: fakeHome, homeDir: fakeHome },
        metadataVersion: 0,
        daemonState: null,
        daemonStateVersion: 0,
      } as any);

      machineClient.setRPCHandlers({
        spawnSession,
        stopSession: () => true,
        requestShutdown: () => {},
      } as any);

      return {
        rpcManager: (machineClient as any).rpcHandlerManager,
        spawnSession,
      };
    }

    it('handles project-config-inspect and project-config-mutate RPCs end-to-end', async () => {
      const { rpcManager } = createMachine();

      const inspected = await rpcManager.invokeLocal(PROJECT_CONFIG_INSPECT_RPC, { directory: projectDir });
      const parsedInspect = ProjectConfigInspectResponseSchema.parse(inspected);
      expect(parsedInspect.directory).toBe(projectDir);

      const mutated = await rpcManager.invokeLocal(PROJECT_CONFIG_MUTATE_RPC, {
        directory: projectDir,
        action: {
          type: 'instructionSave',
          relativePath: 'CLAUDE.md',
          content: '# Saved via RPC\n',
        },
      });
      const parsedMutate = ProjectConfigMutateResponseSchema.parse(mutated);
      expect(parsedMutate.ok).toBe(true);
      if (parsedMutate.ok) {
        const claudeMd = parsedMutate.snapshot.instructionFiles.find((f) => f.relativePath === 'CLAUDE.md');
        expect(claudeMd?.content).toBe('# Saved via RPC\n');
      }

      const invalid = await rpcManager.invokeLocal(PROJECT_CONFIG_MUTATE_RPC, {
        directory: projectDir,
        action: { type: 'unknownAction' },
      });
      expect(ProjectConfigMutateResponseSchema.parse(invalid)).toMatchObject({
        ok: false,
        code: 'invalid_request',
      });
    });

    it('forwards valid custom environmentVariables on spawn-happy-session and filters unsafe entries', async () => {
      const { rpcManager, spawnSession } = createMachine();

      await rpcManager.invokeLocal('spawn-happy-session', {
        directory: projectDir,
        agent: 'claude',
        environmentVariables: {
          CUSTOM_API_URL: 'https://api.example.com',
          EMPTY_ALLOWED: '',
          HAPPY_SUBSESSION_DEPTH: '2',
          'BAD=KEY': 'nope',
          '': 'empty-key',
          NON_STRING: 123 as any,
        },
      });

      expect(spawnSession).toHaveBeenCalledWith(
        expect.objectContaining({
          directory: projectDir,
          agent: 'claude',
          environmentVariables: {
            CUSTOM_API_URL: 'https://api.example.com',
            EMPTY_ALLOWED: '',
          },
        }),
      );
    });
  });
});
