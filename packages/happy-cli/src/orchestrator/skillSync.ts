import { existsSync, readdirSync, readFileSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { resolveAntigravityCommand } from '@/antigravity/constants';
import { getCodexHomeDir } from '@/codex/utils/codexHome';
import { resolveDeepSeekCommand, resolveDeepSeekHome } from '@/deepseek/constants';
import { qoderConfigDir } from '@/qoder/constants';
import { logger } from '@/ui/logger';
import { writeManagedAssetIfChanged } from '@/utils/managedAsset';
import { ORCHESTRATOR_COMMAND_NAME, ORCHESTRATOR_PROVIDERS, ORCHESTRATOR_SKILL_MD } from './skillAssets';

let didSync = false;

const LEGACY_ORCHESTRATOR_COMMAND_MARKER = 'Use only the `orchestrator_*` tools';

function writeIfChanged(filePath: string, content: string): void {
  writeManagedAssetIfChanged(filePath, content, ORCHESTRATOR_COMMAND_NAME);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Windows installs expose bare names as .cmd/.exe/.bat, not extensionless files. */
function executableNames(command: string): string[] {
  if (process.platform !== 'win32' || /\.(cmd|exe|bat)$/i.test(command)) return [command];
  return [command, `${command}.cmd`, `${command}.exe`, `${command}.bat`];
}

/** True when an executable can be found on PATH or in ~/.local/bin (or is an absolute path). */
function commandExists(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (command.includes('/') || command.includes('\\')) return isFile(command);
  const dirs = [
    ...(env.PATH ?? '').split(delimiter).filter(Boolean),
    join(env.HOME?.trim() || homedir(), '.local', 'bin'),
  ];
  return dirs.some((dir) => executableNames(command).some((name) => isFile(join(dir, name))));
}

/** A provider gets its skill when its CLI is installed, or when its config dir already exists. */
function shouldPopulate(root: string, command: string): boolean {
  return existsSync(root) || commandExists(command);
}

/**
 * Removes legacy per-provider `/orchestrator:<provider>` command files that older CLI versions
 * wrote into `<configDir>/commands/orchestrator/`. Only deletes files containing Happy's own
 * marker so custom user commands are never touched.
 */
function cleanupLegacyProviderCommands(configRoot: string): void {
  const legacyDir = join(configRoot, 'commands', 'orchestrator');
  if (!existsSync(legacyDir)) return;

  for (const provider of ORCHESTRATOR_PROVIDERS) {
    const filePath = join(legacyDir, `${provider}.md`);
    try {
      if (!existsSync(filePath)) continue;
      const content = readFileSync(filePath, 'utf8');
      if (!content.includes(LEGACY_ORCHESTRATOR_COMMAND_MARKER)) continue;
      unlinkSync(filePath);
      logger.debug(`[orchestrator] removed legacy command file: ${filePath}`);
    } catch (error) {
      logger.debug(`[orchestrator] failed to remove legacy command file ${filePath}: ${error}`);
    }
  }

  try {
    if (readdirSync(legacyDir).length === 0) {
      rmdirSync(legacyDir);
    }
  } catch {
    // Ignore if directory is non-empty or cannot be removed.
  }
}

/**
 * Sync the bundled `orchestrator` skill into every installed agent's config dir: Claude, Codex,
 * Qoder (intl + CN), Antigravity, and DeepSeek. Gemini has no skill layout and is excluded.
 *
 * - Runs once per session process, before the agent starts.
 * - A target is populated when its CLI is installed (on PATH / ~/.local/bin) or its config dir
 *   already exists; otherwise it is skipped so uninstalled tools get no directories.
 * - `managedAsset` decides whether an existing file is updated: marked files always, unmarked
 *   files only when created before the fixed adoption cutoff.
 * - Best-effort: never throws.
 */
export function syncOrchestratorAssets(): void {
  if (didSync) return;
  didSync = true;

  const home = homedir();

  // Claude — $CLAUDE_CONFIG_DIR or ~/.claude
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  if (shouldPopulate(claudeRoot, 'claude')) {
    writeIfChanged(join(claudeRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
    cleanupLegacyProviderCommands(claudeRoot);
  }

  // Codex — $CODEX_HOME or ~/.codex
  const codexRoot = getCodexHomeDir();
  if (shouldPopulate(codexRoot, 'codex')) {
    writeIfChanged(join(codexRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
  }

  // Qoder — $QODER_CONFIG_DIR / $QODERCN_CONFIG_DIR, defaulting to ~/.qoder / ~/.qoder-cn
  for (const build of ['intl', 'cn'] as const) {
    const root = qoderConfigDir(build);
    const command = process.env.HAPPY_QODER_PATH?.trim()
      || (build === 'cn' ? 'qoderclicn' : 'qodercli');
    if (!shouldPopulate(root, command)) continue;
    writeIfChanged(join(root, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
    cleanupLegacyProviderCommands(root);
  }

  // Antigravity — ~/.gemini/config
  const antigravityRoot = join(home, '.gemini', 'config');
  if (shouldPopulate(antigravityRoot, resolveAntigravityCommand())) {
    writeIfChanged(join(antigravityRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
  }

  // DeepSeek Harness — $DSH_HOME or ~/.dsh
  const deepseekRoot = resolveDeepSeekHome();
  if (shouldPopulate(deepseekRoot, resolveDeepSeekCommand())) {
    writeIfChanged(join(deepseekRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
  }
}
