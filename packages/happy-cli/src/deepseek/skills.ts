/**
 * Local filesystem skill discovery for DeepSeek Harness (`dsh`).
 *
 * `dsh --profile acp` deliberately omits ACP `available_commands_update` notifications, even
 * though `@deepseek-ai/dsh-skill-filesystem` and `@deepseek-ai/dsh-tool-skill` load skills from
 * disk and accept `/<skill-name>` invocations in user prompts.
 *
 * Mirroring `@deepseek-ai/dsh-skill-filesystem`, this module scans (in precedence order):
 *   1. `<projectRoot>/.dsh/skills` (`REPO`)
 *   2. `<projectRoot>/.agents/skills` (`REPO`)
 *   3. `<dshHome>/skills` (`USER`, skipping `.system`)
 *   4. `<agentsHome>/skills` (`USER`)
 * where `<projectRoot>` is the nearest ancestor containing `.git` (falling back to `cwd`).
 */

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { SessionCapabilities } from '@/api/types';
import { isHappySyncedAsset, type CommandScope, type SlashCommandMetadataEntry } from '@/commands/acpCommandMetadata';
import { addBuiltinSlashCommands } from '@/commands/builtinCommands';
import { addOrchestratorSlashCommands } from '@/orchestrator/slashCommands';
import { parseMarkdownFrontmatter, readYamlString } from '@/utils/yaml';

const DEEPSEEK_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const LEGACY_INVOCATION_KEYS = ['disableModelInvocation', 'modelInvocable', 'userInvocable'] as const;

export const DEEPSEEK_PLAN_SLASH_COMMAND: SlashCommandMetadataEntry = {
  name: 'plan',
  description: 'Enter plan mode (/plan [task] or /plan off)',
  kind: 'command',
  scope: 'SYSTEM',
};

export const DEEPSEEK_COMPACT_SLASH_COMMAND: SlashCommandMetadataEntry = {
  name: 'compact',
  description: 'Compact older conversation history',
  supportsArguments: false,
  kind: 'command',
  scope: 'SYSTEM',
};

export interface DiscoverDeepSeekSkillsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export interface AddDeepSeekSlashCommandsOptions extends DiscoverDeepSeekSkillsOptions {
  /** Whether to include the native `/compact` command (defaults to `true`). */
  includeCompact?: boolean;
}

interface SkillRoot {
  path: string;
  scope: CommandScope;
  skipSystem?: boolean;
}

function normalizePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Matches `dsh-skill-filesystem`'s project root lookup: nearest ancestor with `.git`, else `cwd`. */
function findProjectRoot(cwd: string): string {
  const start = resolve(cwd);
  let current = start;
  while (true) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return start;
    current = parent;
  }
}

function parseFrontmatterBoolean(
  data: Record<string, unknown>,
  key: string,
): { ok: true; value: boolean | undefined } | { ok: false } {
  if (!Object.hasOwn(data, key)) return { ok: true, value: undefined };
  const value = data[key];
  if (typeof value === 'boolean') return { ok: true, value };
  if (value === 1 || value === '1') return { ok: true, value: true };
  if (value === 0 || value === '0') return { ok: true, value: false };
  if (typeof value === 'string') {
    switch (value.toLowerCase()) {
      case 'true':
      case 'yes':
      case 'on':
        return { ok: true, value: true };
      case 'false':
      case 'no':
      case 'off':
        return { ok: true, value: false };
    }
  }
  return { ok: false };
}

function resolveEntryKind(fullPath: string, entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): 'directory' | 'file' | null {
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return 'file';
  if (!entry.isSymbolicLink()) return null;
  try {
    const info = statSync(fullPath);
    if (info.isDirectory()) return 'directory';
    if (info.isFile()) return 'file';
    return null;
  } catch {
    return null;
  }
}

function scanDeepSeekSkillRoot(
  root: SkillRoot,
  visitedRoots: Set<string>,
  byName: Map<string, SlashCommandMetadataEntry | null>,
): void {
  if (!existsSync(root.path)) return;
  const canonicalRoot = normalizePath(root.path);
  if (visitedRoots.has(canonicalRoot)) return;
  visitedRoots.add(canonicalRoot);

  let entries;
  try {
    entries = readdirSync(root.path, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (root.skipSystem && entry.name === '.system') continue;

    const fullPath = join(root.path, entry.name);
    const kind = resolveEntryKind(fullPath, entry);
    const skillFilePath = kind === 'directory'
      ? join(fullPath, 'SKILL.md')
      : kind === 'file' && entry.name.endsWith('.md')
        ? fullPath
        : null;
    if (!skillFilePath) continue;

    let content: string;
    try {
      const info = statSync(skillFilePath);
      if (!info.isFile()) continue;
      content = readFileSync(skillFilePath, 'utf8');
    } catch {
      continue;
    }

    const frontmatter = parseMarkdownFrontmatter(content);
    if (!frontmatter) continue;

    const name = readYamlString(frontmatter.name);
    const description = readYamlString(frontmatter.description, true);
    if (!name || !description || !DEEPSEEK_SKILL_NAME_RE.test(name)) continue;

    if (LEGACY_INVOCATION_KEYS.some((key) => Object.hasOwn(frontmatter, key))) continue;

    const disableModel = parseFrontmatterBoolean(frontmatter, 'disable-model-invocation');
    const userInvocable = parseFrontmatterBoolean(frontmatter, 'user-invocable');
    if (!disableModel.ok || !userInvocable.ok) continue;

    if (byName.has(name)) continue;

    // Higher-precedence roots win even when they set `user-invocable: false` — store `null` so a
    // lower-priority root with the same name cannot leak through.
    if (userInvocable.value === false) {
      byName.set(name, null);
      continue;
    }

    const resolvedScope: CommandScope = root.scope === 'USER' && isHappySyncedAsset(content)
      ? 'SYSTEM'
      : root.scope;

    byName.set(name, {
      name,
      description,
      kind: 'skill',
      scope: resolvedScope,
    });
  }
}

/**
 * Discovers user-invocable DeepSeek Harness skills for `cwd` in `dsh-skill-filesystem` precedence order.
 */
export function discoverDeepSeekSlashCommandMetadata(
  cwd: string,
  options: DiscoverDeepSeekSkillsOptions = {},
): SlashCommandMetadataEntry[] {
  const homeDir = options.homeDir ?? os.homedir();
  const env = options.env ?? process.env;
  const projectRoot = findProjectRoot(cwd);
  const dshHome = env.DSH_HOME?.trim() || join(homeDir, '.dsh');
  const agentsHome = env.DSH_AGENTS_HOME?.trim() || join(homeDir, '.agents');

  const roots: SkillRoot[] = [
    { path: join(projectRoot, '.dsh', 'skills'), scope: 'REPO' },
    { path: join(projectRoot, '.agents', 'skills'), scope: 'REPO' },
    { path: join(dshHome, 'skills'), scope: 'USER', skipSystem: true },
    { path: join(agentsHome, 'skills'), scope: 'USER' },
  ];

  const visitedRoots = new Set<string>();
  const byName = new Map<string, SlashCommandMetadataEntry | null>();
  for (const root of roots) {
    scanDeepSeekSkillRoot(root, visitedRoots, byName);
  }

  return Array.from(byName.values()).filter((entry): entry is SlashCommandMetadataEntry => entry !== null);
}

/**
 * Merges locally discovered DeepSeek skills, `/plan`, `/compact` (when enabled), Happy built-in
 * commands, and `/orchestrator` into a `SessionCapabilities` object. Happy-intercepted commands
 * take precedence over same-named disk skills because `runDeepSeek` handles them before forwarding
 * to `dsh`.
 */
export function addDeepSeekSlashCommands(
  capabilities: SessionCapabilities,
  cwd: string,
  options: AddDeepSeekSlashCommandsOptions = {},
): SessionCapabilities {
  const discoveredSkills = discoverDeepSeekSlashCommandMetadata(cwd, options);
  type CapabilitySlashCommand = NonNullable<SessionCapabilities['slashCommandMetadata']>[number];
  const byName = new Map<string, CapabilitySlashCommand>();
  for (const item of capabilities.slashCommandMetadata ?? []) {
    byName.set(item.name, item);
  }
  for (const skill of discoveredSkills) {
    byName.set(skill.name, skill);
  }
  byName.set(DEEPSEEK_PLAN_SLASH_COMMAND.name, DEEPSEEK_PLAN_SLASH_COMMAND);
  if (options.includeCompact !== false) {
    byName.set(DEEPSEEK_COMPACT_SLASH_COMMAND.name, DEEPSEEK_COMPACT_SLASH_COMMAND);
  } else {
    const existing = byName.get(DEEPSEEK_COMPACT_SLASH_COMMAND.name);
    if (existing?.kind === 'command' && existing.scope === 'SYSTEM') {
      byName.delete(DEEPSEEK_COMPACT_SLASH_COMMAND.name);
    }
  }

  return addOrchestratorSlashCommands(addBuiltinSlashCommands({
    ...capabilities,
    slashCommandMetadata: Array.from(byName.values()),
  }));
}
