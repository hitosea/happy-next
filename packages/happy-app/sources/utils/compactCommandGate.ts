import { getCompactSupportForAgent } from 'happy-wire';

const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;
const COMPACT_WITH_ARGS_PATTERN = /^\/compact\s+\S/i;

export type CompactBlockReason = 'unsupported' | 'arguments-not-supported';

/**
 * Returns true when user input invokes `/compact` (with or without arguments).
 */
export function isCompactSlashCommandInput(text: string): boolean {
    return COMPACT_COMMAND_PATTERN.test(text.trim());
}

/**
 * Returns true when user input invokes `/compact` with non-empty arguments.
 */
export function hasCompactSlashCommandArguments(text: string): boolean {
    return COMPACT_WITH_ARGS_PATTERN.test(text.trim());
}

/**
 * Returns true when the given agent flavor does not support `/compact` context compaction.
 */
export function isCompactUnsupportedForFlavor(flavor: string | null | undefined): boolean {
    return getCompactSupportForAgent(flavor) === 'unsupported';
}

/**
 * Determine whether `/compact` input must be blocked before sending, and why:
 * - `'unsupported'`: agent does not support `/compact` at all (Gemini)
 * - `'arguments-not-supported'`: agent supports bare `/compact` only (Codex, DeepSeek)
 * - `null`: allowed to send
 */
export function getCompactBlockReason(text: string, flavor: string | null | undefined): CompactBlockReason | null {
    if (!isCompactSlashCommandInput(text)) return null;
    const support = getCompactSupportForAgent(flavor);
    if (support === 'unsupported') {
        return 'unsupported';
    }
    if (support === 'bare-only' && hasCompactSlashCommandArguments(text)) {
        return 'arguments-not-supported';
    }
    return null;
}

/**
 * Returns true when `/compact` input must be blocked before sending so it is not forwarded
 * to an unsupported agent or rejected after dropping the user's draft.
 */
export function shouldBlockCompactInput(text: string, flavor: string | null | undefined): boolean {
    return getCompactBlockReason(text, flavor) !== null;
}
