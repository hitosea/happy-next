import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { qoderConfigDir } from '@/qoder/constants';
import { logger } from '@/ui/logger';
import { getCodexHomeDir } from '@/codex/utils/codexHome';
import { shouldEnableOrchestratorTools } from './prompt';
import { ORCHESTRATOR_PROVIDERS, ORCHESTRATOR_SKILL_MD } from './skillAssets';

let didSync = false;

const LEGACY_ORCHESTRATOR_COMMAND_MARKER = 'Use only the `orchestrator_*` tools';

function writeIfChanged(filePath: string, content: string): void {
  try {
    if (existsSync(filePath) && readFileSync(filePath, 'utf8') === content) return;
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');
    logger.debug(`[orchestrator] synced skill asset: ${filePath}`);
  } catch (error) {
    logger.debug(`[orchestrator] failed to sync ${filePath}: ${error}`);
  }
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
 * Sync the bundled `orchestrator` skill into the Claude, Codex, Qoder, and Antigravity config dirs
 * so controller sessions get the unified `orchestrator` entry out of the box, and clean up legacy
 * per-provider `/orchestrator:<provider>` command files left behind by older CLI versions.
 *
 * - Idempotent: each file is written only when its content differs (no churn).
 * - Best-effort: never throws — a failed write is logged and skipped so it cannot break startup.
 * - Worker sessions are skipped (they must not orchestrate / recurse).
 * - A provider's config dir is populated only if it already exists — we never create ~/.claude,
 *   $CLAUDE_CONFIG_DIR, $CODEX_HOME, ~/.qoder, or ~/.gemini/config for a tool the user has not set up.
 * - Runs once per process.
 *
 * Gemini CLI and DeepSeek Harness have no synced skill layout here and instead register/expand the
 * single `/orchestrator` command via `addOrchestratorSlashCommands` / `expandOrchestratorSlashCommand`.
 */
export function syncOrchestratorAssets(): void {
  if (didSync) return;
  didSync = true;
  if (!shouldEnableOrchestratorTools()) return;

  const home = homedir();

  // Claude — $CLAUDE_CONFIG_DIR or ~/.claude. Only populate it if it already exists.
  const claudeRoot = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  if (existsSync(claudeRoot)) {
    writeIfChanged(join(claudeRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
    cleanupLegacyProviderCommands(claudeRoot);
  }

  // Codex — $CODEX_HOME/skills, defaulting to ~/.codex/skills.
  const codexRoot = getCodexHomeDir();
  if (existsSync(codexRoot)) {
    writeIfChanged(join(codexRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
  }

  // Qoder — $QODER_CONFIG_DIR / $QODERCN_CONFIG_DIR, defaulting to ~/.qoder / ~/.qoder-cn.
  const qoderRoots = [qoderConfigDir('intl'), qoderConfigDir('cn')];
  for (const qoderRoot of qoderRoots.filter((root) => existsSync(root))) {
    writeIfChanged(join(qoderRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
    cleanupLegacyProviderCommands(qoderRoot);
  }

  // Antigravity — ~/.gemini/config/skills/orchestrator/SKILL.md.
  const antigravityConfigRoot = join(home, '.gemini', 'config');
  if (existsSync(antigravityConfigRoot)) {
    writeIfChanged(join(antigravityConfigRoot, 'skills', 'orchestrator', 'SKILL.md'), ORCHESTRATOR_SKILL_MD);
  }
}
