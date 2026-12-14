import { getBaseSystemPrompt, type BaseSystemPromptOptions } from '@/orchestrator/prompt';

/** System prompt for Claude sessions: chat title (unless pinned), file sharing, and the Happy CLI guide. */
export function getSystemPrompt(options: BaseSystemPromptOptions = {}): string {
    return getBaseSystemPrompt(process.env, options);
}

export const systemPrompt = getSystemPrompt();
