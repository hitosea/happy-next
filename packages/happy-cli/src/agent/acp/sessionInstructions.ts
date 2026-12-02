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

/**
 * Environment variable carrying the `appendSystemPrompt` the app will send with its messages, set by
 * the daemon at spawn so a backend started before the first message already runs with it.
 */
export const APPEND_SYSTEM_PROMPT_ENV = 'HAPPY_APPEND_SYSTEM_PROMPT';

/** Reads (and removes, so agent tools don't inherit it) the spawn-time `appendSystemPrompt`. */
export function takeSpawnAppendSystemPrompt(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env[APPEND_SYSTEM_PROMPT_ENV];
  delete env[APPEND_SYSTEM_PROMPT_ENV];
  return resolveAppendSystemPromptUpdate(value);
}

/**
 * Resolves the effective `appendSystemPrompt` after receiving a message.
 * - If `meta` explicitly carries `appendSystemPrompt`, a non-blank string replaces it and null/blank resets it.
 * - If `meta` omits `appendSystemPrompt` (e.g. orchestrator callback or scheduled task turn), the current value is kept.
 */
export function resolveAppendSystemPromptUpdate(
  current: string | null | undefined,
  meta?: { appendSystemPrompt?: string | null } | null,
): string | undefined {
  if (meta && Object.prototype.hasOwnProperty.call(meta, 'appendSystemPrompt')) {
    const next = meta.appendSystemPrompt;
    return typeof next === 'string' && next.trim().length > 0 ? next : undefined;
  }
  return typeof current === 'string' && current.trim().length > 0 ? current : undefined;
}

/**
 * Decides whether an already-running ACP backend must restart to apply a new native system prompt,
 * and whether that restart should resume the existing ACP session or start a fresh one (empty warm-up).
 */
export function planAcpSystemPromptRestart(opts: {
  hasBackend: boolean;
  appliedSystemPrompt: string | undefined;
  targetSystemPrompt: string | undefined;
  hasSessionHistory: boolean;
  currentSessionId: string | null | undefined;
}): { shouldRestart: boolean; resumeSessionId: string | undefined } {
  if (!opts.hasBackend || opts.appliedSystemPrompt === opts.targetSystemPrompt) {
    return { shouldRestart: false, resumeSessionId: undefined };
  }
  return {
    shouldRestart: true,
    resumeSessionId: opts.hasSessionHistory ? (opts.currentSessionId ?? undefined) : undefined,
  };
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
