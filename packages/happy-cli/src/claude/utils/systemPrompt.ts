import { getBaseSystemPrompt } from '@/orchestrator/prompt';

/** System prompt for Claude sessions: chat title, file sharing, and the Happy CLI guide. */
export const systemPrompt = getBaseSystemPrompt();
