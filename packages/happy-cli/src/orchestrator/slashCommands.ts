import type { SessionCapabilities } from '@/api/types';
import { shouldEnableOrchestratorTools } from './prompt';
import {
  buildOrchestratorCommandPrompt,
  ORCHESTRATOR_COMMAND_DESCRIPTION,
  ORCHESTRATOR_COMMAND_NAME,
} from './skillAssets';

export const ORCHESTRATOR_SLASH_COMMAND_METADATA = [
  {
    name: ORCHESTRATOR_COMMAND_NAME,
    description: ORCHESTRATOR_COMMAND_DESCRIPTION,
    kind: 'skill' as const,
    scope: 'SYSTEM' as const,
  },
];

export const ORCHESTRATOR_SLASH_COMMANDS = ORCHESTRATOR_SLASH_COMMAND_METADATA.map((command) => command.name);

function mergeByName<T extends { name: string }>(existing: T[] | undefined, added: T[]): T[] {
  const byName = new Map<string, T>();
  for (const item of existing ?? []) byName.set(item.name, item);
  for (const item of added) byName.set(item.name, item);
  return Array.from(byName.values());
}

function mergeStrings(existing: string[] | undefined, added: readonly string[]): string[] {
  return Array.from(new Set([...(existing ?? []), ...added]));
}

export function addOrchestratorSlashCommands(capabilities: SessionCapabilities): SessionCapabilities {
  if (!shouldEnableOrchestratorTools()) return capabilities;
  return {
    ...capabilities,
    slashCommands: mergeStrings(capabilities.slashCommands, ORCHESTRATOR_SLASH_COMMANDS),
    slashCommandMetadata: mergeByName(
      capabilities.slashCommandMetadata,
      ORCHESTRATOR_SLASH_COMMAND_METADATA,
    ),
  };
}

export type ExpandedOrchestratorSlashCommand = {
  name: string;
  prompt: string;
};

export function expandOrchestratorSlashCommand(message: string): ExpandedOrchestratorSlashCommand | null {
  const match = message.trim().match(/^\/orchestrator(?:\s+([\s\S]*))?$/);
  if (!match) return null;

  const task = match[1]?.trim() ?? '';
  return {
    name: ORCHESTRATOR_COMMAND_NAME,
    prompt: buildOrchestratorCommandPrompt(task),
  };
}
