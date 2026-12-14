import * as z from 'zod';

export const SlashCommandScopeSchema = z.enum(['REPO', 'USER', 'PLUGIN', 'SYSTEM']);
export type SlashCommandScope = z.infer<typeof SlashCommandScopeSchema>;

export const SlashCommandKindSchema = z.enum(['command', 'skill']);
export type SlashCommandKind = z.infer<typeof SlashCommandKindSchema>;

export const SlashCommandMetadataSchema = z.object({
    name: z.string(),
    description: z.string().optional(),
    /** Optional argument hint rendered in autocomplete menus (e.g. `[instructions]`, `[title]`). */
    argumentHint: z.string().optional(),
    /** Whether this command accepts arguments (e.g. false for Codex/DeepSeek `/compact`). */
    supportsArguments: z.boolean().optional(),
    kind: SlashCommandKindSchema,
    scope: SlashCommandScopeSchema.optional(),
    source: z.string().optional(),
});
export type SlashCommandMetadata = z.infer<typeof SlashCommandMetadataSchema>;

/**
 * Per-agent `/compact` capability:
 * - `with-args`: supports both bare `/compact` and `/compact <instructions>` (Claude, Antigravity, Qoder, Qoder CN)
 * - `bare-only`: supports bare `/compact` only; arguments are rejected before sending (Codex, DeepSeek)
 * - `unsupported`: `/compact` is unavailable and blocked (Gemini)
 */
export type CompactSupportMode = 'with-args' | 'bare-only' | 'unsupported';

export const COMPACT_ARGUMENT_HINT = '[instructions]' as const;

export function getCompactSupportForAgent(flavor: string | null | undefined): CompactSupportMode {
    const normalized = flavor?.trim().toLowerCase();
    if (normalized === 'gemini') return 'unsupported';
    if (normalized === 'codex' || normalized === 'deepseek') return 'bare-only';
    return 'with-args';
}

export function getCompactArgumentHintForAgent(flavor: string | null | undefined): string | undefined {
    return getCompactSupportForAgent(flavor) === 'with-args' ? COMPACT_ARGUMENT_HINT : undefined;
}
