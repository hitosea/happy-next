/**
 * ACP first-turn prompt (Antigravity, DeepSeek, Qoder)
 *
 * ACP takes one prompt string, so Happy's session guidance rides along with the
 * first user message. It goes after the message: qodercli treats a prompt that
 * starts with a tag as context and leaves it out of the history it replays on
 * session/load. The tag lets a resumed session strip the guidance again before
 * showing that message in the app.
 */

const INSTRUCTIONS_TAG = 'happy-session-instructions';
const INSTRUCTIONS_BLOCK = new RegExp(`\\s*<${INSTRUCTIONS_TAG}>[\\s\\S]*?</${INSTRUCTIONS_TAG}>\\s*$`);

export function composeAcpSystemPrompt(opts: {
  appendSystemPrompt?: string | null;
  firstTurnInstruction?: string | null;
}): string | undefined {
  const guidance = [opts.appendSystemPrompt, opts.firstTurnInstruction]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter((part) => part.length > 0)
    .join('\n\n');
  return guidance || undefined;
}

export function buildAcpFirstTurnPrompt(opts: {
  userMessage: string;
  appendSystemPrompt?: string | null;
  firstTurnInstruction?: string | null;
}): string {
  const guidance = composeAcpSystemPrompt(opts);
  return guidance ? `${opts.userMessage}\n\n<${INSTRUCTIONS_TAG}>\n${guidance}\n</${INSTRUCTIONS_TAG}>` : opts.userMessage;
}

export function stripAcpSessionInstructions(text: string): string {
  return text.replace(INSTRUCTIONS_BLOCK, '');
}
