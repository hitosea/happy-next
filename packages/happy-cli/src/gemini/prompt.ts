export type BuildGeminiFirstTurnPromptOptions = {
  userMessage: string;
  appendSystemPrompt?: string | null;
  firstTurnInstruction?: string | null;
};

/**
 * Gemini ACP currently receives a single prompt string, so keep system-like guidance
 * before the user message to preserve instruction hierarchy as much as this transport allows.
 */
export function buildGeminiFirstTurnPrompt({
  userMessage,
  appendSystemPrompt,
  firstTurnInstruction,
}: BuildGeminiFirstTurnPromptOptions): string {
  return [appendSystemPrompt, firstTurnInstruction, userMessage]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n\n');
}

export type BuildGeminiTurnPromptOptions = {
  userMessage: string;
  needsSessionGuidance: boolean;
  appliedAppendSystemPrompt?: string;
  appendSystemPrompt?: string | null;
  firstTurnInstruction?: string | null;
  resumeContextPrefix?: string;
  historyContext?: string;
};

/**
 * Builds the prompt sent to Gemini ACP for a turn, ensuring session guidance is injected on:
 * - the first turn of a new ACP session (including after `/clear` or model/mode restart), and
 * - any later turn where `appendSystemPrompt` arrives or changes (e.g. App takeover after a scheduled run or DooTask binding).
 */
export function buildGeminiTurnPrompt({
  userMessage,
  needsSessionGuidance,
  appliedAppendSystemPrompt,
  appendSystemPrompt,
  firstTurnInstruction,
  resumeContextPrefix,
  historyContext,
}: BuildGeminiTurnPromptOptions): {
  prompt: string;
  nextNeedsSessionGuidance: boolean;
  nextAppliedAppendSystemPrompt: string | undefined;
} {
  const normalizedAppend = typeof appendSystemPrompt === 'string' && appendSystemPrompt.trim().length > 0
    ? appendSystemPrompt
    : undefined;
  const body = `${resumeContextPrefix ?? ''}${historyContext ?? ''}${userMessage}`;

  if (needsSessionGuidance) {
    return {
      prompt: buildGeminiFirstTurnPrompt({
        appendSystemPrompt: normalizedAppend,
        firstTurnInstruction,
        userMessage: body,
      }),
      nextNeedsSessionGuidance: false,
      nextAppliedAppendSystemPrompt: normalizedAppend,
    };
  }

  if (normalizedAppend && normalizedAppend !== appliedAppendSystemPrompt) {
    return {
      prompt: buildGeminiFirstTurnPrompt({
        appendSystemPrompt: normalizedAppend,
        userMessage: body,
      }),
      nextNeedsSessionGuidance: false,
      nextAppliedAppendSystemPrompt: normalizedAppend,
    };
  }

  return {
    prompt: body,
    nextNeedsSessionGuidance: false,
    nextAppliedAppendSystemPrompt: appliedAppendSystemPrompt,
  };
}
