/**
 * Pre-session capability discovery for the new-session screen.
 *
 * A running session reports its slash commands and skills once the agent starts. The new-session
 * screen has no session yet, so the daemon reads the same on-disk sources for the chosen directory
 * and agent, letting the app offer `/` and `$` autocomplete for the first message.
 */

import os from 'node:os';
import type { SessionCapabilities } from '@/api/types';
import { discoverClaudeSlashCommandMetadata } from '@/claude/utils/slashCommandMetadata';
import { discoverCodexSkills } from '@/codex/utils/skillDiscovery';
import { addBuiltinSlashCommands } from '@/commands/builtinCommands';
import { enrichAcpCommands } from '@/commands/acpCommandMetadata';
import { addOrchestratorSlashCommands } from '@/orchestrator/slashCommands';
import type { QoderBuild } from '@/qoder/constants';
import { listQoderCommands } from '@/qoder/sessions';
import { listAntigravityCommands } from '@/antigravity/models';
import { logger } from '@/ui/logger';

export type DiscoverCapabilitiesAgent = 'claude' | 'codex' | 'gemini' | 'antigravity' | 'deepseek' | 'qoder';

export async function discoverCapabilities(
    agent: DiscoverCapabilitiesAgent,
    directory: string,
    homeDir = os.homedir(),
    qoderBuild?: QoderBuild,
): Promise<SessionCapabilities> {
    // Claude, Codex, Qoder and Antigravity pick up the synced `orchestrator` skill from disk
    // (Codex via discoverCodexSkills; Claude/Qoder/Antigravity natively or over ACP).
    // Gemini and DeepSeek have no synced skill layout, so Happy registers `/orchestrator` directly.
    const discoverers: Record<DiscoverCapabilitiesAgent, () => SessionCapabilities | Promise<SessionCapabilities>> = {
        claude: () => ({ slashCommandMetadata: discoverClaudeSlashCommandMetadata(directory, homeDir) }),
        codex: () => addBuiltinSlashCommands({
            skills: discoverCodexSkills(directory, homeDir),
        }),
        gemini: () => addOrchestratorSlashCommands(addBuiltinSlashCommands({})),
        qoder: async () => {
            const commands = await listQoderCommands(directory, qoderBuild).catch((error) => {
                logger.debug('[Qoder] Could not list commands', error);
                return [];
            });
            return addBuiltinSlashCommands({
                slashCommandMetadata: enrichAcpCommands(commands, {
                    agent: 'qoder',
                    cwd: directory,
                    homeDir,
                    qoderBuild,
                }),
            });
        },
        antigravity: async () => {
            const commands = await listAntigravityCommands(directory).catch((error) => {
                logger.debug('[Antigravity] Could not list commands', error);
                return [];
            });
            return addBuiltinSlashCommands({
                slashCommandMetadata: enrichAcpCommands(commands, {
                    agent: 'antigravity',
                    cwd: directory,
                    homeDir,
                }),
            });
        },
        deepseek: () => addOrchestratorSlashCommands(addBuiltinSlashCommands({
            slashCommandMetadata: [
                { name: 'plan', description: 'Enter plan mode (/plan [task] or /plan off)', kind: 'command' as const, scope: 'SYSTEM' as const },
            ],
        })),
    };
    return discoverers[agent]();
}
