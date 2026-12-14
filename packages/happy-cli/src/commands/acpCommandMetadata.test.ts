import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { enrichAcpCommands } from './acpCommandMetadata';
import { handleConfigMetadataEvent } from '@/agent/acp/sessionUpdateHandlers';
import { ORCHESTRATOR_SKILL_MD } from '@/orchestrator/skillAssets';

const createdDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'acp-command-metadata-'));
  createdDirs.push(dir);
  return dir;
}

function writeSkill(root: string, dirName: string, name: string, description: string): void {
  const skillDir = join(root, dirName);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n`,
    'utf8',
  );
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('enrichAcpCommands', () => {
  it('classifies Antigravity repo, user, plugin, built-in skills and built-in commands', () => {
    const cwd = createTempDir();
    const homeDir = createTempDir();

    // Repo skill
    writeSkill(join(cwd, '.agents', 'skills'), 'happy-ota', 'happy-ota', 'Publish OTA');
    // User skill
    writeSkill(join(homeDir, '.gemini', 'config', 'skills'), 'my-helper', 'my-helper', 'User helper');
    // Plugin skill
    const pluginDir = join(homeDir, '.gemini', 'config', 'plugins', 'team-kit');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'plugin.json'), JSON.stringify({ name: 'team-kit' }), 'utf8');
    writeSkill(join(pluginDir, 'skills'), 'deploy-check', 'deploy-check', 'Check deploy');
    // Built-in skill
    writeSkill(join(homeDir, '.gemini', 'antigravity-cli', 'builtin', 'skills'), 'run-workflow', 'run-workflow', 'Run workflows');

    const enriched = enrichAcpCommands(
      [
        { name: 'compact', description: 'Compact conversation' },
        { name: 'happy-ota', description: 'Publish OTA from ACP' },
        { name: 'my-helper', description: 'User helper' },
        { name: 'team-kit:deploy-check', description: 'Check deploy' },
        { name: 'run-workflow', description: 'Run workflows' },
      ],
      { agent: 'antigravity', cwd, homeDir },
    );

    expect(enriched).toEqual([
      { name: 'compact', description: 'Compact conversation', kind: 'command', scope: 'SYSTEM' },
      { name: 'happy-ota', description: 'Publish OTA from ACP', kind: 'skill', scope: 'REPO' },
      { name: 'my-helper', description: 'User helper', kind: 'skill', scope: 'USER' },
      { name: 'team-kit:deploy-check', description: 'Check deploy', kind: 'skill', scope: 'PLUGIN', source: 'team-kit' },
      { name: 'run-workflow', description: 'Run workflows', kind: 'skill', scope: 'SYSTEM' },
    ]);
  });

  it('classifies Qoder repo, user, plugin, Happy-synced, and built-in commands', () => {
    const cwd = createTempDir();
    const homeDir = createTempDir();
    const qoderDir = join(homeDir, '.qoder');

    // Repo skill
    writeSkill(join(cwd, '.agents', 'skills'), 'happy-ios-build', 'happy-ios-build', 'Build iOS');
    // Personal user skill
    writeSkill(join(qoderDir, 'skills'), 'custom-notes', 'custom-notes', 'Custom notes');
    // Happy-synced orchestrator skill under ~/.qoder -> classified as SYSTEM
    mkdirSync(join(qoderDir, 'skills', 'orchestrator'), { recursive: true });
    writeFileSync(join(qoderDir, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD, 'utf8');
    // Plugin skill in Qoder plugin cache
    const pluginCacheDir = join(qoderDir, 'plugins', 'cache', 'qoder-plugins', 'dootask', '1.0.0');
    writeSkill(join(pluginCacheDir, 'skills'), 'sync-tasks', 'sync-tasks', 'Sync tasks');

    const enriched = enrichAcpCommands(
      [
        { name: 'quest', description: 'Built-in quest workflow' },
        { name: 'happy-ios-build', description: 'Build iOS' },
        { name: 'custom-notes', description: 'Custom notes' },
        { name: 'orchestrator', description: 'Delegate work' },
        { name: 'dootask:sync-tasks', description: 'Sync tasks' },
      ],
      { agent: 'qoder', cwd, homeDir, qoderBuild: 'intl', env: {} },
    );

    expect(enriched).toEqual([
      { name: 'quest', description: 'Built-in quest workflow', kind: 'command', scope: 'SYSTEM' },
      { name: 'happy-ios-build', description: 'Build iOS', kind: 'skill', scope: 'REPO' },
      { name: 'custom-notes', description: 'Custom notes', kind: 'skill', scope: 'USER' },
      { name: 'orchestrator', description: 'Delegate work', kind: 'skill', scope: 'SYSTEM' },
      { name: 'dootask:sync-tasks', description: 'Sync tasks', kind: 'skill', scope: 'PLUGIN', source: 'dootask' },
    ]);
  });
});

describe('handleConfigMetadataEvent available_commands', () => {
  it('replaces previous ACP commands without duplicating them while preserving Happy built-ins', () => {
    let caps: Record<string, any> = {
      slashCommandMetadata: [
        { name: 'preview-html', description: 'Preview HTML', kind: 'command', scope: 'SYSTEM' },
      ],
    };
    const updateCapabilities = (fn: (c: any) => any) => { caps = fn(caps); };

    const enrichCommands = (commands: { name: string; description?: string }[]) =>
      commands.map((c) => ({ ...c, kind: 'command' as const, scope: 'SYSTEM' as const }));

    handleConfigMetadataEvent('available_commands', [{ name: 'goal', description: 'Goal v1' }], () => {}, updateCapabilities, { enrichCommands });
    handleConfigMetadataEvent('available_commands', [{ name: 'goal', description: 'Goal v2' }, { name: 'plan', description: 'Plan' }], () => {}, updateCapabilities, { enrichCommands });

    expect(caps.slashCommandMetadata).toEqual([
      { name: 'preview-html', description: 'Preview HTML', kind: 'command', scope: 'SYSTEM' },
      { name: 'goal', description: 'Goal v2', kind: 'command', scope: 'SYSTEM' },
      { name: 'plan', description: 'Plan', kind: 'command', scope: 'SYSTEM' },
    ]);
  });

  it('syncs ACP session_info_update titles while respecting summaryPinned unless explicit rename', () => {
    let meta: Record<string, any> = { summary: { text: 'Initial', updatedAt: 1 } };
    const updateMetadata = (fn: (m: any) => any) => { meta = fn(meta); };

    // Auto provider title updates unpinned metadata
    expect(handleConfigMetadataEvent('session_info_update', { title: 'Provider Title', explicitRename: false }, updateMetadata)).toBe(true);
    expect(meta.summary.text).toBe('Provider Title');
    expect(meta.summaryPinned).toBeUndefined();

    // Pinned title ignores auto provider title updates
    meta = { ...meta, summaryPinned: true };
    handleConfigMetadataEvent('session_info_update', { title: 'Stale Auto Title', explicitRename: false }, updateMetadata);
    expect(meta.summary.text).toBe('Provider Title');

    // Explicit /rename overrides and pins
    handleConfigMetadataEvent('session_info_update', { title: 'User Renamed', explicitRename: true }, updateMetadata);
    expect(meta.summary.text).toBe('User Renamed');
    expect(meta.summaryPinned).toBe(true);
  });
});
