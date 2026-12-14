const COMPACT_COMMAND_PATTERN = /^\/compact(?:\s|$)/i;

const UNSUPPORTED_COMPACT_FLAVORS = new Set<string>([
    'gemini',
]);

/**
 * Returns true when user input invokes `/compact` (with or without arguments).
 */
export function isCompactSlashCommandInput(text: string): boolean {
    return COMPACT_COMMAND_PATTERN.test(text.trim());
}

/**
 * Returns true when the given agent flavor does not support `/compact` context compaction.
 */
export function isCompactUnsupportedForFlavor(flavor: string | null | undefined): boolean {
    if (!flavor) return false;
    return UNSUPPORTED_COMPACT_FLAVORS.has(flavor.trim().toLowerCase());
}

/**
 * Returns true when `/compact` input must be blocked before sending so it is not forwarded
 * to an unsupported agent as an ordinary prompt.
 */
export function shouldBlockCompactInput(text: string, flavor: string | null | undefined): boolean {
    return isCompactUnsupportedForFlavor(flavor) && isCompactSlashCommandInput(text);
}
