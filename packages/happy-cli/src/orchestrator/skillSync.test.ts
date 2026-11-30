import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ORCHESTRATOR_COMMAND_DESCRIPTION,
  ORCHESTRATOR_SKILL_MD,
  buildOrchestratorCommandPrompt,
} from './skillAssets';

// Redirect homedir() to a per-test temp dir so the sync never touches the real ~/.claude / ~/.codex.
const hoisted = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, homedir: () => hoisted.home };
});

// Env keys that influence the sync — cleared per test for determinism, restored afterward.
const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'QODER_CONFIG_DIR', 'QODERCN_CONFIG_DIR', 'HAPPY_ORCH_ONESHOT', 'HAPPY_ORCH_EXECUTION_ID'] as const;

describe('syncOrchestratorAssets', () => {
  let home: string;
  let savedEnv: Record<string, string | undefined>;

  const claudeSkill = () => join(home, '.claude', 'skills', 'orchestrator', 'SKILL.md');
  const claudeCmd = (provider: string) => join(home, '.claude', 'commands', 'orchestrator', `${provider}.md`);
  const codexSkill = () => join(home, '.codex', 'skills', 'orchestrator', 'SKILL.md');
  const qoderSkill = (dir = '.qoder') => join(home, dir, 'skills', 'orchestrator', 'SKILL.md');
  const qoderCmd = (provider: string, dir = '.qoder') => join(home, dir, 'commands', 'orchestrator', `${provider}.md`);
  const agySkill = () => join(home, '.gemini', 'config', 'skills', 'orchestrator', 'SKILL.md');

  // Fresh module each run so the once-per-process guard (didSync) is reset.
  async function runSync(): Promise<void> {
    vi.resetModules();
    const mod = await import('./skillSync');
    mod.syncOrchestratorAssets();
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'orch-sync-'));
    hoisted.home = home;
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('writes nothing and creates no config dir when none of the provider config dirs exist', async () => {
    await runSync();
    expect(existsSync(join(home, '.claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(existsSync(join(home, '.qoder'))).toBe(false);
    expect(existsSync(join(home, '.qoder-cn'))).toBe(false);
    expect(existsSync(join(home, '.gemini'))).toBe(false);
  });

  it('syncs the orchestrator skill into ~/.claude without creating per-provider command files', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    await runSync();
    expect(readFileSync(claudeSkill(), 'utf8')).toBe(ORCHESTRATOR_SKILL_MD);
    expect(existsSync(claudeCmd('claude'))).toBe(false);
    expect(existsSync(join(home, '.codex'))).toBe(false);
  });

  it('cleans up legacy per-provider orchestrator command files while leaving custom commands untouched', async () => {
    const legacyClaudeDir = join(home, '.claude', 'commands', 'orchestrator');
    const legacyQoderDir = join(home, '.qoder', 'commands', 'orchestrator');
    mkdirSync(legacyClaudeDir, { recursive: true });
    mkdirSync(legacyQoderDir, { recursive: true });

    // Legacy Happy-generated files (contain Happy's marker)
    writeFileSync(claudeCmd('claude'), '---\ndescription: old\n---\nUse only the `orchestrator_*` tools', 'utf8');
    writeFileSync(claudeCmd('codex'), '---\ndescription: old\n---\nUse only the `orchestrator_*` tools', 'utf8');
    writeFileSync(qoderCmd('qoder'), '---\ndescription: old\n---\nUse only the `orchestrator_*` tools', 'utf8');
    // Custom user command without Happy's marker
    writeFileSync(claudeCmd('gemini'), '---\ndescription: my custom command\n---\nDo my own thing', 'utf8');

    await runSync();

    expect(existsSync(claudeCmd('claude'))).toBe(false);
    expect(existsSync(claudeCmd('codex'))).toBe(false);
    expect(existsSync(claudeCmd('gemini'))).toBe(true);
    expect(existsSync(qoderCmd('qoder'))).toBe(false);
    expect(existsSync(legacyQoderDir)).toBe(false);
  });

  it('populates ~/.codex and never creates ~/.claude when only ~/.codex exists', async () => {
    mkdirSync(join(home, '.codex'), { recursive: true });
    await runSync();
    expect(readFileSync(codexSkill(), 'utf8')).toBe(ORCHESTRATOR_SKILL_MD);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });

  it('populates ~/.qoder, ~/.qoder-cn, and ~/.gemini/config only when they exist', async () => {
    mkdirSync(join(home, '.qoder'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    await runSync();
    expect(readFileSync(qoderSkill(), 'utf8')).toBe(ORCHESTRATOR_SKILL_MD);
    expect(readFileSync(agySkill(), 'utf8')).toBe(ORCHESTRATOR_SKILL_MD);
    expect(existsSync(join(home, '.qoder-cn'))).toBe(false);

    mkdirSync(join(home, '.qoder-cn'), { recursive: true });
    await runSync();
    expect(readFileSync(qoderSkill('.qoder-cn'), 'utf8')).toBe(ORCHESTRATOR_SKILL_MD);
  });

  it('writes nothing for a worker (oneshot) session even when config dirs exist', async () => {
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(join(home, '.codex'), { recursive: true });
    mkdirSync(join(home, '.gemini', 'config'), { recursive: true });
    process.env.HAPPY_ORCH_ONESHOT = '1';
    await runSync();
    expect(existsSync(claudeSkill())).toBe(false);
    expect(existsSync(codexSkill())).toBe(false);
    expect(existsSync(agySkill())).toBe(false);
  });

  it('honors QODER_CONFIG_DIR and QODERCN_CONFIG_DIR for the qoder targets', async () => {
    const customDir = join(home, 'custom-qoder');
    const customCnDir = join(home, 'custom-qoder-cn');
    mkdirSync(customDir, { recursive: true });
    mkdirSync(customCnDir, { recursive: true });
    process.env.QODER_CONFIG_DIR = customDir;
    process.env.QODERCN_CONFIG_DIR = customCnDir;
    await runSync();
    expect(existsSync(join(customDir, 'skills', 'orchestrator', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(customCnDir, 'skills', 'orchestrator', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.qoder'))).toBe(false);
  });

  it('honors CODEX_HOME and CLAUDE_CONFIG_DIR overrides', async () => {
    const customCodex = join(home, 'custom-codex');
    const customClaude = join(home, 'custom-claude');
    mkdirSync(customCodex, { recursive: true });
    mkdirSync(customClaude, { recursive: true });
    process.env.CODEX_HOME = customCodex;
    process.env.CLAUDE_CONFIG_DIR = customClaude;
    await runSync();
    expect(existsSync(join(customCodex, 'skills', 'orchestrator', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(customClaude, 'skills', 'orchestrator', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.codex'))).toBe(false);
    expect(existsSync(join(home, '.claude'))).toBe(false);
  });
});

describe('orchestrator skill frontmatter and command prompt', () => {
  const frontmatter = ORCHESTRATOR_SKILL_MD.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const descriptionLine = frontmatter.split('\n').find((line) => line.startsWith('description:'));

  it('keeps the public skill name and single-line description stable', () => {
    expect(frontmatter).toContain('name: orchestrator');
    expect(descriptionLine).toBe(`description: ${ORCHESTRATOR_COMMAND_DESCRIPTION}`);
    expect(descriptionLine).not.toMatch(/^description:\s*[>|]/);
  });

  it('keeps the public skill available for implicit invocation', () => {
    expect(frontmatter).not.toContain('disable-model-invocation: true');
    expect(ORCHESTRATOR_SKILL_MD).toContain('If this skill is selected implicitly');
    expect(ORCHESTRATOR_SKILL_MD).toContain('do not carry the mode into unrelated topics');
    expect(ORCHESTRATOR_SKILL_MD).toContain('until the user explicitly exits');
  });

  it('builds the explicit /orchestrator prompt with core constraints', () => {
    const prompt = buildOrchestratorCommandPrompt('review auth.ts in parallel');
    expect(prompt).toContain('explicitly invoked /orchestrator');
    expect(prompt).toContain('review auth.ts in parallel');
    expect(prompt).toContain('Use only the `orchestrator_*` tools');
    expect(prompt).toContain('call `orchestrator_get_context`');
    expect(prompt).toContain('`<orchestrator-callback>`');
    expect(prompt).not.toContain('If this skill is selected implicitly');
  });
});
