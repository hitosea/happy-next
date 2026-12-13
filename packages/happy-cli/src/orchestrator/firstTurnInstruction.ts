import { getBaseSystemPrompt } from './prompt';

export type FirstTurnInstructionOptions = {
  includeChatTitle?: boolean;
};

/**
 * First-turn tool guidance for sessions: chat title, file sharing, and the Happy CLI
 * guide. Orchestration guidance lives in the synced `orchestrator` skill, not in this prompt.
 */
export function getFirstTurnInstruction(
  env: NodeJS.ProcessEnv = process.env,
  options: FirstTurnInstructionOptions = {},
): string {
  return getBaseSystemPrompt(env, options);
}
