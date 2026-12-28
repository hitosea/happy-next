import * as z from 'zod';
import type { Metadata } from '@/sync/storageTypes';

export const MAX_QUICK_COMMANDS = 100;
export const MAX_QUICK_COMMAND_NAME_LENGTH = 80;
export const MAX_QUICK_COMMAND_CONTENT_LENGTH = 4000;
export const MAX_QUICK_COMMAND_REPO_KEY_LENGTH = 512;

export const QuickCommandScopeSchema = z.enum(['global', 'repo']);
export type QuickCommandScope = z.infer<typeof QuickCommandScopeSchema>;

export const QuickCommandActionSchema = z.enum(['agent-prompt', 'terminal-command']);
export type QuickCommandAction = z.infer<typeof QuickCommandActionSchema>;

export const QuickCommandSchema = z.object({
    id: z.string().min(1).max(128),
    name: z.string().trim().min(1).max(MAX_QUICK_COMMAND_NAME_LENGTH),
    scope: QuickCommandScopeSchema,
    repoKey: z.string().trim().min(1).max(MAX_QUICK_COMMAND_REPO_KEY_LENGTH).optional(),
    action: QuickCommandActionSchema,
    content: z.string().min(1).max(MAX_QUICK_COMMAND_CONTENT_LENGTH),
    autoSubmit: z.boolean().optional(),
}).superRefine((value, ctx) => {
    if (value.scope === 'repo' && !value.repoKey) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['repoKey'],
            message: 'repoKey is required when scope is repo',
        });
    }
});

export type QuickCommand = z.infer<typeof QuickCommandSchema>;

export const QuickCommandsListSchema = z.array(QuickCommandSchema).max(MAX_QUICK_COMMANDS);

export type QuickCommandValidationError =
    | 'name-required'
    | 'name-too-long'
    | 'content-required'
    | 'content-too-long'
    | 'repo-key-required'
    | 'max-limit-reached';

export type QuickCommandMutationResult =
    | { ok: true; commands: QuickCommand[]; item: QuickCommand }
    | { ok: false; error: QuickCommandValidationError };

export interface QuickCommandDraft {
    id?: string;
    name: string;
    scope: QuickCommandScope;
    repoKey?: string;
    action: QuickCommandAction;
    content: string;
    autoSubmit?: boolean;
}

/**
 * Normalize a repository or directory path into a stable repo key.
 */
export function normalizeRepoKey(value: string | null | undefined): string | undefined {
    if (!value) return undefined;
    const trimmed = value.trim().replace(/[\\/]+$/, '');
    return trimmed ? trimmed.slice(0, MAX_QUICK_COMMAND_REPO_KEY_LENGTH) : undefined;
}

/**
 * Derive all distinct normalized repository scope keys for a session
 * (ordered by preference: `githubRepo`, `worktreeBasePath`, `path`).
 */
export function resolveSessionRepoKeys(
    metadata: Pick<Metadata, 'githubRepo' | 'worktreeBasePath' | 'path'> | null | undefined,
): string[] {
    if (!metadata) return [];
    const seen = new Set<string>();
    const keys: string[] = [];
    for (const raw of [metadata.githubRepo, metadata.worktreeBasePath, metadata.path]) {
        const normalized = normalizeRepoKey(raw);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            keys.push(normalized);
        }
    }
    return keys;
}

/**
 * Derive the repository scope key for a session (preferring `githubRepo`, then `worktreeBasePath`, then `path`).
 */
export function resolveSessionRepoKey(metadata: Pick<Metadata, 'githubRepo' | 'worktreeBasePath' | 'path'> | null | undefined): string | undefined {
    return resolveSessionRepoKeys(metadata)[0];
}

/**
 * Derive normalized repository scope keys for a terminal tab by combining the associated
 * session's repo keys (if any) with the terminal's current working directory.
 */
export function resolveTerminalRepoKeys(
    cwd?: string | null,
    contextSessionMetadata?: Pick<Metadata, 'githubRepo' | 'worktreeBasePath' | 'path'> | null,
): string[] {
    const keys = resolveSessionRepoKeys(contextSessionMetadata);
    const normalizedCwd = normalizeRepoKey(cwd);
    if (normalizedCwd && !keys.includes(normalizedCwd)) {
        keys.push(normalizedCwd);
    }
    return keys;
}

/**
 * Derive normalized repository scope keys for the new-session screen, preferring explicit or
 * session-inferred `githubRepo` first and falling back to the selected directory/repo paths.
 */
export function resolveNewSessionRepoKeys(options: {
    githubRepo?: string | null;
    paths?: readonly (string | null | undefined)[];
    machineId?: string | null;
    sessions?: readonly {
        metadata?: Pick<Metadata, 'machineId' | 'githubRepo' | 'worktreeBasePath' | 'path'> | null;
    }[];
}): string[] {
    const normalizedPaths: string[] = [];
    const pathSet = new Set<string>();
    for (const rawPath of options.paths ?? []) {
        const normalized = normalizeRepoKey(rawPath);
        if (normalized && !pathSet.has(normalized)) {
            pathSet.add(normalized);
            normalizedPaths.push(normalized);
        }
    }

    const keys: string[] = [];
    const seen = new Set<string>();
    const addKey = (raw: string | null | undefined) => {
        const normalized = normalizeRepoKey(raw);
        if (normalized && !seen.has(normalized)) {
            seen.add(normalized);
            keys.push(normalized);
        }
    };

    addKey(options.githubRepo);
    if (options.machineId && normalizedPaths.length > 0 && options.sessions) {
        for (const session of options.sessions) {
            const meta = session.metadata;
            if (!meta || meta.machineId !== options.machineId || !meta.githubRepo) continue;
            const sessionBase = normalizeRepoKey(meta.worktreeBasePath);
            const sessionPath = normalizeRepoKey(meta.path);
            if ((sessionBase && pathSet.has(sessionBase)) || (sessionPath && pathSet.has(sessionPath))) {
                addKey(meta.githubRepo);
            }
        }
    }

    for (const path of normalizedPaths) {
        addKey(path);
    }

    return keys;
}

/**
 * Derive a short human-readable label from a repoKey (e.g. `owner/repo` or directory basename).
 */
export function formatRepoKeyLabel(repoKey: string | null | undefined): string {
    if (!repoKey) return '';
    const trimmed = repoKey.trim().replace(/[\\/]+$/, '');
    if (!trimmed) return '';
    // Keep `owner/repo` intact when it does not look like an absolute filesystem path.
    if (!trimmed.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(trimmed) && !trimmed.startsWith('~')) {
        return trimmed;
    }
    const parts = trimmed.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? trimmed;
}

/**
 * Filter quick commands applicable to a surface (`agent-prompt`, `terminal-command`, or `all`),
 * matching `global` plus current `repoKey` / `repoKeys` commands, ordered repo-first then alphabetically.
 */
export function filterQuickCommands(
    commands: readonly QuickCommand[],
    options: {
        action?: QuickCommandAction | 'all';
        repoKey?: string | null;
        repoKeys?: readonly (string | null | undefined)[];
        includeAllRepos?: boolean;
        query?: string;
        matchNameOnly?: boolean;
    } = {},
): QuickCommand[] {
    const {
        action = 'all',
        repoKey,
        repoKeys,
        includeAllRepos = false,
        query,
        matchNameOnly = false,
    } = options;
    const candidateRepoKeys = new Set<string>();
    const normalizedSingle = normalizeRepoKey(repoKey);
    if (normalizedSingle) {
        candidateRepoKeys.add(normalizedSingle);
    }
    if (repoKeys) {
        for (const key of repoKeys) {
            const normalized = normalizeRepoKey(key);
            if (normalized) {
                candidateRepoKeys.add(normalized);
            }
        }
    }
    const q = query?.trim().toLowerCase() ?? '';

    return commands
        .filter((cmd) => {
            if (action !== 'all' && cmd.action !== action) return false;
            if (!includeAllRepos && cmd.scope === 'repo') {
                const cmdRepoKey = normalizeRepoKey(cmd.repoKey);
                if (!cmdRepoKey || !candidateRepoKeys.has(cmdRepoKey)) {
                    return false;
                }
            }
            if (q) {
                if (matchNameOnly) {
                    return cmd.name.toLowerCase().includes(q);
                }
                return cmd.name.toLowerCase().includes(q)
                    || cmd.content.toLowerCase().includes(q)
                    || (cmd.repoKey?.toLowerCase().includes(q) ?? false);
            }
            return true;
        })
        .sort((a, b) => {
            const scopeRank = (item: QuickCommand) => (item.scope === 'repo' ? 0 : 1);
            return scopeRank(a) - scopeRank(b) || a.name.localeCompare(b.name);
        });
}

export function generateQuickCommandId(): string {
    return `qc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Validate and insert/update a quick command in an immutable list, enforcing all length & count guardrails.
 */
export function upsertQuickCommand(
    existing: readonly QuickCommand[],
    draft: QuickCommandDraft,
): QuickCommandMutationResult {
    const trimmedName = draft.name.trim();
    if (!trimmedName) {
        return { ok: false, error: 'name-required' };
    }
    if (trimmedName.length > MAX_QUICK_COMMAND_NAME_LENGTH) {
        return { ok: false, error: 'name-too-long' };
    }

    const rawContent = draft.content;
    if (!rawContent.trim()) {
        return { ok: false, error: 'content-required' };
    }
    if (rawContent.length > MAX_QUICK_COMMAND_CONTENT_LENGTH) {
        return { ok: false, error: 'content-too-long' };
    }

    const normalizedRepoKey = draft.scope === 'repo' ? normalizeRepoKey(draft.repoKey) : undefined;
    if (draft.scope === 'repo' && !normalizedRepoKey) {
        return { ok: false, error: 'repo-key-required' };
    }

    const id = draft.id?.trim() || generateQuickCommandId();
    const existingIndex = existing.findIndex((item) => item.id === id);
    if (existingIndex === -1 && existing.length >= MAX_QUICK_COMMANDS) {
        return { ok: false, error: 'max-limit-reached' };
    }

    const candidate: QuickCommand = {
        id,
        name: trimmedName,
        scope: draft.scope,
        ...(normalizedRepoKey ? { repoKey: normalizedRepoKey } : {}),
        action: draft.action,
        content: rawContent,
        ...(draft.autoSubmit !== undefined ? { autoSubmit: draft.autoSubmit } : {}),
    };

    const parsed = QuickCommandSchema.safeParse(candidate);
    if (!parsed.success) {
        return { ok: false, error: 'content-required' };
    }

    const next = existingIndex >= 0
        ? existing.map((item, idx) => (idx === existingIndex ? parsed.data : item))
        : [...existing, parsed.data];

    return { ok: true, commands: next, item: parsed.data };
}

export function removeQuickCommand(existing: readonly QuickCommand[], id: string): QuickCommand[] {
    return existing.filter((item) => item.id !== id);
}
