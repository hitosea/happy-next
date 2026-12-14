import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discoverCapabilities } from '@/daemon/discoverCapabilities';
import { addDeepSeekSlashCommands, discoverDeepSeekSlashCommandMetadata } from './skills';

const createdDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepseek-skills-'));
  createdDirs.push(dir);
  return dir;
}

function writeBundleSkill(root: string, dirName: string, frontmatter: string, body = '# Body\n'): void {
  const skillDir = join(root, dirName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), `---\n${frontmatter.trim()}\n---\n${body}`, 'utf8');
}

function writeFlatSkill(root: string, fileName: string, frontmatter: string, body = '# Body\n'): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, fileName), `---\n${frontmatter.trim()}\n---\n${body}`, 'utf8');
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('discoverDeepSeekSlashCommandMetadata', () => {
  it('discovers bundle and flat skills from project .dsh/skills, .agents/skills, and user roots in precedence order', () => {
    const repoRoot = createTempDir();
    const nestedCwd = join(repoRoot, 'packages', 'happy-cli');
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    mkdirSync(nestedCwd, { recursive: true });
    const homeDir = createTempDir();

    // Project .dsh/skills (rank 100) overrides .agents/skills (rank 200)
    writeBundleSkill(
      join(repoRoot, '.dsh', 'skills'),
      'deploy',
      'name: deploy\ndescription: Project DSH deploy',
    );
    writeBundleSkill(
      join(repoRoot, '.agents', 'skills'),
      'deploy',
      'name: deploy\ndescription: Project agents deploy',
    );
    writeBundleSkill(
      join(repoRoot, '.agents', 'skills'),
      'happy-ota',
      'name: happy-ota\ndescription: Publish OTA\ndisable-model-invocation: true',
    );
    writeFlatSkill(
      join(repoRoot, '.agents', 'skills'),
      'quick-check.md',
      'name: quick-check\ndescription: Flat markdown skill',
    );

    // User ~/.dsh/skills (rank 400) overrides ~/.agents/skills (rank 500), skipping .system
    writeBundleSkill(
      join(homeDir, '.dsh', 'skills'),
      'user-note',
      'name: user-note\ndescription: User DSH note',
    );
    writeBundleSkill(
      join(homeDir, '.dsh', 'skills', '.system'),
      'internal-only',
      'name: internal-only\ndescription: Should be skipped',
    );
    writeBundleSkill(
      join(homeDir, '.agents', 'skills'),
      'user-note',
      'name: user-note\ndescription: User agents note',
    );
    writeBundleSkill(
      join(homeDir, '.agents', 'skills'),
      'shared-helper',
      'name: shared-helper\ndescription: Shared user helper',
    );

    const skills = discoverDeepSeekSlashCommandMetadata(nestedCwd, { homeDir, env: {} });

    expect(skills).toEqual([
      { name: 'deploy', description: 'Project DSH deploy', kind: 'skill', scope: 'REPO' },
      { name: 'happy-ota', description: 'Publish OTA', kind: 'skill', scope: 'REPO' },
      { name: 'quick-check', description: 'Flat markdown skill', kind: 'skill', scope: 'REPO' },
      { name: 'user-note', description: 'User DSH note', kind: 'skill', scope: 'USER' },
      { name: 'shared-helper', description: 'Shared user helper', kind: 'skill', scope: 'USER' },
    ]);
  });

  it('respects DSH_HOME and DSH_AGENTS_HOME environment overrides', () => {
    const cwd = createTempDir();
    const homeDir = createTempDir();
    const customDshHome = createTempDir();
    const customAgentsHome = createTempDir();

    writeBundleSkill(join(customDshHome, 'skills'), 'dsh-env', 'name: dsh-env\ndescription: From DSH_HOME');
    writeBundleSkill(join(customAgentsHome, 'skills'), 'agents-env', 'name: agents-env\ndescription: From DSH_AGENTS_HOME');
    writeBundleSkill(join(homeDir, '.dsh', 'skills'), 'ignored-home', 'name: ignored-home\ndescription: Ignored');

    const skills = discoverDeepSeekSlashCommandMetadata(cwd, {
      homeDir,
      env: { DSH_HOME: customDshHome, DSH_AGENTS_HOME: customAgentsHome },
    });

    expect(skills).toEqual([
      { name: 'dsh-env', description: 'From DSH_HOME', kind: 'skill', scope: 'USER' },
      { name: 'agents-env', description: 'From DSH_AGENTS_HOME', kind: 'skill', scope: 'USER' },
    ]);
  });

  it('hides user-invocable: false skills and prevents lower-precedence roots from leaking them', () => {
    const repoRoot = createTempDir();
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    const homeDir = createTempDir();

    writeBundleSkill(
      join(repoRoot, '.agents', 'skills'),
      'model-only',
      'name: model-only\ndescription: Model only\nuser-invocable: false',
    );
    writeBundleSkill(
      join(homeDir, '.agents', 'skills'),
      'model-only',
      'name: model-only\ndescription: Lower precedence user-invocable',
    );
    writeBundleSkill(
      join(repoRoot, '.agents', 'skills'),
      'command-only',
      'name: command-only\ndescription: Command only\ndisable-model-invocation: yes\nuser-invocable: on',
    );

    const skills = discoverDeepSeekSlashCommandMetadata(repoRoot, { homeDir, env: {} });

    expect(skills).toEqual([
      { name: 'command-only', description: 'Command only', kind: 'skill', scope: 'REPO' },
    ]);
  });

  it('skips malformed, non-kebab-case, legacy-key, and nested skills while following symlinks', () => {
    const cwd = createTempDir();
    const homeDir = createTempDir();
    const targetDir = createTempDir();
    const agentsSkills = join(cwd, '.agents', 'skills');

    // Invalid skills
    mkdirSync(join(agentsSkills, 'no-frontmatter'), { recursive: true });
    writeFileSync(join(agentsSkills, 'no-frontmatter', 'SKILL.md'), '# No frontmatter\n', 'utf8');
    writeBundleSkill(agentsSkills, 'bad-name', 'name: Bad_Name\ndescription: Non kebab-case');
    writeBundleSkill(agentsSkills, 'missing-desc', 'name: missing-desc');
    writeBundleSkill(agentsSkills, 'legacy-key', 'name: legacy-key\ndescription: Legacy\nuserInvocable: true');
    writeBundleSkill(agentsSkills, 'bad-bool', 'name: bad-bool\ndescription: Bad bool\nuser-invocable: maybe');
    // Nested skill should not be discovered (depth 1 only)
    writeBundleSkill(join(agentsSkills, 'group'), 'nested-skill', 'name: nested-skill\ndescription: Nested');

    // Valid symlinked skill directory
    writeBundleSkill(targetDir, 'linked-skill', 'name: linked-skill\ndescription: Linked skill');
    symlinkSync(join(targetDir, 'linked-skill'), join(agentsSkills, 'linked-skill'));

    const skills = discoverDeepSeekSlashCommandMetadata(cwd, { homeDir, env: {} });

    expect(skills).toEqual([
      { name: 'linked-skill', description: 'Linked skill', kind: 'skill', scope: 'REPO' },
    ]);
  });

  it('exposes discovered skills via addDeepSeekSlashCommands and discoverCapabilities without letting them override Happy commands', async () => {
    const repoRoot = createTempDir();
    mkdirSync(join(repoRoot, '.git'), { recursive: true });
    const homeDir = createTempDir();

    writeBundleSkill(join(repoRoot, '.agents', 'skills'), 'happy-ios-build', 'name: happy-ios-build\ndescription: Build iOS');
    writeBundleSkill(join(repoRoot, '.agents', 'skills'), 'plan', 'name: plan\ndescription: Custom plan skill');
    writeBundleSkill(join(repoRoot, '.agents', 'skills'), 'compact', 'name: compact\ndescription: Custom compact skill');

    const capabilities = await discoverCapabilities('deepseek', repoRoot, homeDir);
    const byName = new Map((capabilities.slashCommandMetadata ?? []).map((entry) => [entry.name, entry]));

    expect(byName.get('happy-ios-build')).toEqual({
      name: 'happy-ios-build',
      description: 'Build iOS',
      kind: 'skill',
      scope: 'REPO',
    });
    expect(byName.get('plan')).toEqual({
      name: 'plan',
      description: 'Enter plan mode (/plan [task] or /plan off)',
      kind: 'command',
      scope: 'SYSTEM',
    });
    expect(byName.get('compact')).toEqual({
      name: 'compact',
      description: 'Compact older conversation history',
      supportsArguments: false,
      kind: 'command',
      scope: 'SYSTEM',
    });
    expect(byName.get('preview-html')?.scope).toBe('SYSTEM');

    // Calling addDeepSeekSlashCommands repeatedly is idempotent
    const again = addDeepSeekSlashCommands(capabilities, repoRoot, { homeDir, env: {} });
    expect(again.slashCommandMetadata).toEqual(capabilities.slashCommandMetadata);

    // When native compaction is unsupported, includeCompact: false omits the SYSTEM /compact command
    const noCompactRepo = createTempDir();
    mkdirSync(join(noCompactRepo, '.git'), { recursive: true });
    const withCompact = addDeepSeekSlashCommands({}, noCompactRepo, { homeDir, env: {}, includeCompact: true });
    expect((withCompact.slashCommandMetadata ?? []).some((entry) => entry.name === 'compact')).toBe(true);
    const withoutCompact = addDeepSeekSlashCommands(withCompact, noCompactRepo, { homeDir, env: {}, includeCompact: false });
    expect((withoutCompact.slashCommandMetadata ?? []).some((entry) => entry.name === 'compact')).toBe(false);
  });
});
