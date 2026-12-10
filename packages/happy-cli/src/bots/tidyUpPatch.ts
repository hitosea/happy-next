import { z } from 'zod';
import { containsSuspectedSecret, parseNoReplyMarker } from 'happy-wire';
import type { BotWorkspaceSync } from './botWorkspaceSync';

const TidyUpMemoryPatchSchema = z.object({
    summary: z.string().max(400).optional(),
    add: z.array(z.string().min(1).max(1_000)).max(100).optional(),
    remove: z.array(z.string().min(1).max(1_000)).max(100).optional(),
    rewrite: z.string().max(32_000).optional(),
});

export type TidyUpMemoryPatch = z.infer<typeof TidyUpMemoryPatchSchema>;

export type ParsedTidyUpOutput =
    | { kind: 'no_reply' }
    | { kind: 'patch'; patch: TidyUpMemoryPatch }
    | { kind: 'invalid'; error: string };

/**
 * Extracts a structured memory patch from a zero-tool nightly `Tidy-up` model response.
 * Supports `<memory_patch>{...}</memory_patch>` tags or raw JSON fenced blocks.
 */
export function parseTidyUpMemoryPatch(rawOutput: string): ParsedTidyUpOutput {
    if (parseNoReplyMarker(rawOutput)) {
        return { kind: 'no_reply' };
    }

    const tagMatch = rawOutput.match(/<memory_patch>\s*([\s\S]*?)\s*<\/memory_patch>/i);
    const fenceMatch = !tagMatch ? rawOutput.match(/```(?:json)?\s*([\s\S]*?)\s*```/i) : null;
    const jsonText = (tagMatch?.[1] ?? fenceMatch?.[1] ?? rawOutput).trim();

    try {
        const parsedJson = JSON.parse(jsonText);
        const validated = TidyUpMemoryPatchSchema.safeParse(parsedJson);
        if (!validated.success) {
            return {
                kind: 'invalid',
                error: `Invalid tidy-up patch schema: ${validated.error.issues[0]?.message ?? 'unknown error'}`,
            };
        }
        return { kind: 'patch', patch: validated.data };
    } catch {
        return {
            kind: 'invalid',
            error: 'Tidy-up output did not contain valid JSON inside <memory_patch>...</memory_patch>',
        };
    }
}

function normalizeLine(line: string): string {
    return line
        .replace(/^[-*•\d.)\s]+/, '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

export type ApplyTidyUpPatchResult =
    | {
        ok: true;
        changed: boolean;
        summary: string;
        addedLines: string[];
        removedLines: string[];
        version?: number;
    }
    | {
        ok: false;
        code: 'INVALID_PATCH' | 'SUSPECTED_SECRET_BLOCKED';
        error: string;
    };

/**
 * Applies a zero-tool `Tidy-up` patch atomically to `MEMORY.md` via `BotWorkspaceSync`,
 * enforcing secret interception, saving a 1-click Undo snapshot, and registering removed
 * lines in the readd guard so stale sessions cannot re-insert archived memories.
 */
export async function applyTidyUpMemoryPatch(
    workspaceSync: BotWorkspaceSync,
    rawOutput: string,
): Promise<ApplyTidyUpPatchResult> {
    const parsed = parseTidyUpMemoryPatch(rawOutput);
    if (parsed.kind === 'no_reply') {
        return {
            ok: true,
            changed: false,
            summary: 'No memory changes needed (NO_REPLY)',
            addedLines: [],
            removedLines: [],
        };
    }
    if (parsed.kind === 'invalid') {
        return {
            ok: false,
            code: 'INVALID_PATCH',
            error: parsed.error,
        };
    }

    const { patch } = parsed;
    const current = (await workspaceSync.read('memory')).content;
    const currentLines = current
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0);

    let nextLines: string[];
    const addedLines: string[] = [];
    const removedLines: string[] = [];

    if (typeof patch.rewrite === 'string') {
        if (containsSuspectedSecret(patch.rewrite)) {
            return {
                ok: false,
                code: 'SUSPECTED_SECRET_BLOCKED',
                error: 'Blocked tidy-up rewrite: detected suspected secret or token.',
            };
        }
        nextLines = patch.rewrite
            .split('\n')
            .map((l) => l.trimEnd())
            .filter((l) => l.trim().length > 0);

        const nextNormSet = new Set(nextLines.map(normalizeLine));
        const curNormSet = new Set(currentLines.map(normalizeLine));
        for (const l of currentLines) {
            if (!nextNormSet.has(normalizeLine(l))) removedLines.push(l);
        }
        for (const l of nextLines) {
            if (!curNormSet.has(normalizeLine(l))) addedLines.push(l);
        }
    } else {
        const removeNeedles = (patch.remove ?? []).map(normalizeLine).filter(Boolean);
        nextLines = [];
        for (const line of currentLines) {
            const norm = normalizeLine(line);
            if (removeNeedles.some((needle) => norm.includes(needle))) {
                removedLines.push(line);
            } else {
                nextLines.push(line);
            }
        }

        const existingNorm = new Set(nextLines.map(normalizeLine));
        for (const addition of patch.add ?? []) {
            if (containsSuspectedSecret(addition)) {
                return {
                    ok: false,
                    code: 'SUSPECTED_SECRET_BLOCKED',
                    error: 'Blocked tidy-up addition: detected suspected secret or token.',
                };
            }
            const clean = addition.trim();
            const norm = normalizeLine(clean);
            if (clean && !existingNorm.has(norm)) {
                nextLines.push(clean);
                addedLines.push(clean);
                existingNorm.add(norm);
            }
        }
    }

    if (addedLines.length === 0 && removedLines.length === 0) {
        return {
            ok: true,
            changed: false,
            summary: patch.summary ?? 'Memory already tidy (no diff)',
            addedLines: [],
            removedLines: [],
        };
    }

    const res = await workspaceSync.replaceMemoryAtomic({
        nextContent: nextLines.join('\n'),
        removedLines,
    });
    if (!res.ok) {
        return {
            ok: false,
            code: 'SUSPECTED_SECRET_BLOCKED',
            error: res.error,
        };
    }

    return {
        ok: true,
        changed: true,
        summary: patch.summary ?? `Updated MEMORY.md (+${addedLines.length} / -${removedLines.length})`,
        addedLines,
        removedLines,
        version: res.version,
    };
}
