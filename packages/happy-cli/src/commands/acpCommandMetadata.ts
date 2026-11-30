import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseMarkdownFrontmatter, readYamlString } from '@/utils/yaml';
import { PREVIEW_HTML_COMMAND_MD } from '@/commands/builtinCommands';
import {
  ORCHESTRATOR_COMMAND_ANTIGRAVITY,
  ORCHESTRATOR_COMMAND_CLAUDE,
  ORCHESTRATOR_COMMAND_CODEX,
  ORCHESTRATOR_COMMAND_DEEPSEEK,
  ORCHESTRATOR_COMMAND_GEMINI,
  ORCHESTRATOR_COMMAND_QODER,
  ORCHESTRATOR_COMMAND_QODERCN,
  ORCHESTRATOR_SKILL_MD,
} from '@/orchestrator/skillAssets';
import { QODER_SLUGS, type QoderBuild } from '@/qoder/constants';

export type CommandKind = 'command' | 'skill';
export type CommandScope = 'REPO' | 'USER' | 'PLUGIN' | 'SYSTEM';

export interface AcpAvailableCommand {
  name: string;
  description?: string;
}

export interface SlashCommandMetadataEntry {
  name: string;
  description?: string;
  kind: CommandKind;
  scope: CommandScope;
  source?: string;
}

export type AcpMetadataAgent = 'antigravity' | 'qoder' | 'gemini' | 'deepseek';

const HAPPY_SYNCED_ASSETS = new Set<string>([
  PREVIEW_HTML_COMMAND_MD,
  ORCHESTRATOR_SKILL_MD,
  ORCHESTRATOR_COMMAND_CLAUDE,
  ORCHESTRATOR_COMMAND_CODEX,
  ORCHESTRATOR_COMMAND_GEMINI,
  ORCHESTRATOR_COMMAND_ANTIGRAVITY,
  ORCHESTRATOR_COMMAND_DEEPSEEK,
  ORCHESTRATOR_COMMAND_QODER,
  ORCHESTRATOR_COMMAND_QODERCN,
]);

/**
 * Returns true when a file under a user's global config directory has the exact content synced
 * by Happy itself (`syncBuiltinCommands` / `syncOrchestratorAssets`), so it is tagged as built-in
 * rather than mislabeled as a user-authored personal skill/command.
 */
export function isHappySyncedAsset(content: string): boolean {
  return HAPPY_SYNCED_ASSETS.has(content);
}

function normalizeCommandName(name: string): string {
  return name.trim().replace(/^\/+/, '');
}

function normalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function findGitRoot(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      encoding: 'utf8',
      timeout: 1000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || cwd;
  } catch {
    return cwd;
  }
}

function collectAncestors(from: string, until: string): string[] {
  const result: string[] = [];
  let current = resolve(from);
  const stop = resolve(until);

  while (true) {
    result.push(current);
    if (current === stop) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  return result;
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

type KnownEntry = Omit<SlashCommandMetadataEntry, 'name'>;

function recordAliases(
  map: Map<string, KnownEntry>,
  aliases: string[],
  entry: KnownEntry,
): void {
  for (const alias of aliases) {
    const normalized = normalizeCommandName(alias);
    if (!normalized || map.has(normalized)) continue;
    map.set(normalized, entry);
  }
}

function scanSkillDir(
  root: string,
  scope: CommandScope,
  map: Map<string, KnownEntry>,
  visitedRoots: Set<string>,
  pluginName?: string,
): void {
  if (!existsSync(root)) return;
  const canonicalRoot = normalizePath(root);
  if (visitedRoots.has(canonicalRoot)) return;
  visitedRoots.add(canonicalRoot);

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillPath = join(root, entry.name, 'SKILL.md');
    let content: string;
    try {
      content = readFileSync(skillPath, 'utf8');
    } catch {
      continue;
    }

    const frontmatter = parseMarkdownFrontmatter(content);
    const skillName = readYamlString(frontmatter?.name) || entry.name;
    const description = readYamlString(frontmatter?.description, true);
    const resolvedScope: CommandScope = scope === 'USER' && isHappySyncedAsset(content)
      ? 'SYSTEM'
      : scope;
    const aliases = pluginName
      ? [`${pluginName}:${skillName}`, skillName, `${pluginName}:${entry.name}`, entry.name]
      : [skillName, entry.name];

    recordAliases(map, aliases, {
      kind: 'skill',
      scope: resolvedScope,
      ...(description ? { description } : {}),
      ...(pluginName && resolvedScope === 'PLUGIN' ? { source: pluginName } : {}),
    });
  }
}

function scanCommandDir(
  root: string,
  scope: CommandScope,
  map: Map<string, KnownEntry>,
  visitedRoots: Set<string>,
  pluginName?: string,
): void {
  if (!existsSync(root)) return;
  const canonicalRoot = normalizePath(root);
  if (visitedRoots.has(canonicalRoot)) return;
  visitedRoots.add(canonicalRoot);

  function visit(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;

      let content: string;
      try {
        content = readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      const rel = relative(root, fullPath).replace(/\\/g, '/').replace(/\.md$/, '');
      const commandName = rel.split('/').join(':');
      const baseName = basename(entry.name, '.md');
      const aliases = commandName === baseName ? [commandName] : [commandName, baseName];
      if (pluginName) {
        aliases.push(...aliases.map((alias) => `${pluginName}:${alias}`));
      }

      const frontmatter = parseMarkdownFrontmatter(content);
      const description = readYamlString(frontmatter?.description, true);
      const resolvedScope: CommandScope = scope === 'USER' && isHappySyncedAsset(content)
        ? 'SYSTEM'
        : scope;

      recordAliases(map, aliases, {
        kind: 'command',
        scope: resolvedScope,
        ...(description ? { description } : {}),
        ...(pluginName && resolvedScope === 'PLUGIN' ? { source: pluginName } : {}),
      });
    }
  }

  visit(root);
}

function readPluginNameFromDir(pluginDir: string, fallback: string): string {
  for (const manifestRel of [
    'plugin.json',
    join('.antigravity-plugin', 'plugin.json'),
    join('.gemini-plugin', 'plugin.json'),
    join('.claude-plugin', 'plugin.json'),
    join('.qoder-plugin', 'plugin.json'),
  ]) {
    const manifest = readJsonFile(join(pluginDir, manifestRel)) as { name?: unknown } | null;
    if (typeof manifest?.name === 'string' && manifest.name.trim()) {
      return manifest.name.trim();
    }
  }
  return fallback;
}

function scanAntigravityPluginsDir(
  pluginsRoot: string,
  scope: CommandScope,
  map: Map<string, KnownEntry>,
  visitedRoots: Set<string>,
): void {
  if (!existsSync(pluginsRoot)) return;
  let entries;
  try {
    entries = readdirSync(pluginsRoot, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const pluginDir = join(pluginsRoot, entry.name);
    const pluginName = readPluginNameFromDir(pluginDir, entry.name);
    scanSkillDir(join(pluginDir, 'skills'), scope, map, visitedRoots, scope === 'PLUGIN' ? pluginName : undefined);
  }
}

function scanQoderPlugins(
  configDir: string,
  repoRoot: string,
  map: Map<string, KnownEntry>,
  visitedRoots: Set<string>,
): void {
  const pluginsRoot = join(configDir, 'plugins');
  if (!existsSync(pluginsRoot)) return;

  const installed = readJsonFile(join(pluginsRoot, 'installed_plugins.json')) as {
    plugins?: Record<string, Array<{ installPath?: string; projectPath?: string }>>;
  } | null;

  if (installed?.plugins) {
    const enabled: Record<string, unknown> = {};
    for (const settingsPath of [
      join(configDir, 'settings.json'),
      join(repoRoot, '.qoder', 'settings.json'),
      join(repoRoot, '.qoder', 'settings.local.json'),
    ]) {
      const settings = readJsonFile(settingsPath) as { enabledPlugins?: Record<string, unknown> } | null;
      Object.assign(enabled, settings?.enabledPlugins);
    }

    const normalizedRepoRoot = normalizePath(repoRoot);
    for (const [source, installs] of Object.entries(installed.plugins)) {
      if (enabled[source] === false || !Array.isArray(installs)) continue;
      const install = installs.find((item) => !item.projectPath || normalizePath(item.projectPath) === normalizedRepoRoot);
      if (!install?.installPath) continue;
      const pluginName = source.split('@')[0]?.trim() || basename(install.installPath);
      scanSkillDir(join(install.installPath, 'skills'), 'PLUGIN', map, visitedRoots, pluginName);
      scanSkillDir(join(install.installPath, '.qoder', 'skills'), 'PLUGIN', map, visitedRoots, pluginName);
      scanSkillDir(join(install.installPath, '.claude', 'skills'), 'PLUGIN', map, visitedRoots, pluginName);
      scanCommandDir(join(install.installPath, 'commands'), 'PLUGIN', map, visitedRoots, pluginName);
      scanCommandDir(join(install.installPath, '.qoder', 'commands'), 'PLUGIN', map, visitedRoots, pluginName);
      scanCommandDir(join(install.installPath, '.claude', 'commands'), 'PLUGIN', map, visitedRoots, pluginName);
    }
    return;
  }

  // Fallback when no installed_plugins.json is present: walk plugins/cache/<marketplace>/<plugin>/<version>.
  const cacheRoot = join(pluginsRoot, 'cache');
  if (!existsSync(cacheRoot)) return;
  try {
    for (const marketplace of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!marketplace.isDirectory()) continue;
      const marketDir = join(cacheRoot, marketplace.name);
      for (const plugin of readdirSync(marketDir, { withFileTypes: true })) {
        if (!plugin.isDirectory() && !plugin.isSymbolicLink()) continue;
        const pluginParent = join(marketDir, plugin.name);
        for (const version of readdirSync(pluginParent, { withFileTypes: true })) {
          if (!version.isDirectory() && !version.isSymbolicLink()) continue;
          const versionDir = join(pluginParent, version.name);
          const pluginName = readPluginNameFromDir(versionDir, plugin.name);
          scanSkillDir(join(versionDir, 'skills'), 'PLUGIN', map, visitedRoots, pluginName);
          scanCommandDir(join(versionDir, 'commands'), 'PLUGIN', map, visitedRoots, pluginName);
        }
      }
    }
  } catch {
    // Ignore unreadable cache directories.
  }
}

function resolveQoderConfigDir(build: QoderBuild, homeDir: string, env: NodeJS.ProcessEnv): string {
  const override = build === 'cn' ? env.QODERCN_CONFIG_DIR : env.QODER_CONFIG_DIR;
  return override || join(homeDir, `.${QODER_SLUGS[build]}`);
}

function buildKnownAcpCommandMap(opts: {
  agent: AcpMetadataAgent;
  cwd: string;
  homeDir: string;
  qoderBuild?: QoderBuild;
  env: NodeJS.ProcessEnv;
}): Map<string, KnownEntry> {
  const { agent, cwd, homeDir, qoderBuild = 'intl', env } = opts;
  const map = new Map<string, KnownEntry>();
  const visitedSkillRoots = new Set<string>();
  const visitedCommandRoots = new Set<string>();
  const repoRoot = findGitRoot(cwd);
  const ancestors = collectAncestors(cwd, repoRoot);

  if (agent === 'antigravity') {
    for (const ancestor of ancestors) {
      for (const dirName of ['.agents', '.agent', '_agents', '_agent']) {
        scanSkillDir(join(ancestor, dirName, 'skills'), 'REPO', map, visitedSkillRoots);
        scanAntigravityPluginsDir(join(ancestor, dirName, 'plugins'), 'PLUGIN', map, visitedSkillRoots);
      }
    }
    scanSkillDir(join(homeDir, '.gemini', 'config', 'skills'), 'USER', map, visitedSkillRoots);
    scanSkillDir(join(homeDir, '.agents', 'skills'), 'USER', map, visitedSkillRoots);
    scanAntigravityPluginsDir(join(homeDir, '.gemini', 'config', 'plugins'), 'PLUGIN', map, visitedSkillRoots);

    const agyBuiltin = join(homeDir, '.gemini', 'antigravity-cli', 'builtin');
    scanSkillDir(join(agyBuiltin, 'skills'), 'SYSTEM', map, visitedSkillRoots);
    scanAntigravityPluginsDir(join(agyBuiltin, 'plugins'), 'SYSTEM', map, visitedSkillRoots);
    return map;
  }

  if (agent === 'qoder') {
    for (const ancestor of ancestors) {
      scanSkillDir(join(ancestor, '.qoder', 'skills'), 'REPO', map, visitedSkillRoots);
      scanSkillDir(join(ancestor, '.agents', 'skills'), 'REPO', map, visitedSkillRoots);
      scanSkillDir(join(ancestor, '.claude', 'skills'), 'REPO', map, visitedSkillRoots);
      scanCommandDir(join(ancestor, '.qoder', 'commands'), 'REPO', map, visitedCommandRoots);
      scanCommandDir(join(ancestor, '.claude', 'commands'), 'REPO', map, visitedCommandRoots);
    }

    const configDir = resolveQoderConfigDir(qoderBuild, homeDir, env);
    scanSkillDir(join(configDir, 'skills'), 'USER', map, visitedSkillRoots);
    scanSkillDir(join(homeDir, '.agents', 'skills'), 'USER', map, visitedSkillRoots);
    scanCommandDir(join(configDir, 'commands'), 'USER', map, visitedCommandRoots);
    scanQoderPlugins(configDir, repoRoot, map, visitedSkillRoots);
    return map;
  }

  if (agent === 'gemini') {
    for (const ancestor of ancestors) {
      scanSkillDir(join(ancestor, '.gemini', 'skills'), 'REPO', map, visitedSkillRoots);
      scanSkillDir(join(ancestor, '.agents', 'skills'), 'REPO', map, visitedSkillRoots);
      scanCommandDir(join(ancestor, '.gemini', 'commands'), 'REPO', map, visitedCommandRoots);
    }
    scanSkillDir(join(homeDir, '.gemini', 'skills'), 'USER', map, visitedSkillRoots);
    scanSkillDir(join(homeDir, '.agents', 'skills'), 'USER', map, visitedSkillRoots);
    scanCommandDir(join(homeDir, '.gemini', 'commands'), 'USER', map, visitedCommandRoots);
    return map;
  }

  // DeepSeek Harness
  for (const ancestor of ancestors) {
    scanSkillDir(join(ancestor, '.agents', 'skills'), 'REPO', map, visitedSkillRoots);
  }
  scanSkillDir(join(homeDir, '.agents', 'skills'), 'USER', map, visitedSkillRoots);
  return map;
}

/**
 * Enriches ACP `available_commands_update` entries with `kind`, `scope`, and plugin `source`
 * by cross-referencing the agent's on-disk project, user, plugin, and built-in directories.
 * Any announced command not matched on disk is classified as an agent built-in (`SYSTEM`).
 */
export function enrichAcpCommands(
  commands: readonly AcpAvailableCommand[],
  opts: {
    agent: AcpMetadataAgent;
    cwd?: string;
    homeDir?: string;
    qoderBuild?: QoderBuild;
    env?: NodeJS.ProcessEnv;
  },
): SlashCommandMetadataEntry[] {
  const cwd = opts.cwd || process.cwd();
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env ?? process.env;
  const known = buildKnownAcpCommandMap({
    agent: opts.agent,
    cwd,
    homeDir,
    qoderBuild: opts.qoderBuild,
    env,
  });

  return commands.map(({ name: rawName, description: rawDescription }) => {
    const name = normalizeCommandName(rawName);
    const matched = known.get(name);
    const description = rawDescription?.trim() || matched?.description;
    if (matched) {
      return {
        name,
        ...(description ? { description } : {}),
        kind: matched.kind,
        scope: matched.scope,
        ...(matched.source ? { source: matched.source } : {}),
      };
    }
    return {
      name,
      ...(description ? { description } : {}),
      kind: 'command',
      scope: 'SYSTEM',
    };
  });
}
