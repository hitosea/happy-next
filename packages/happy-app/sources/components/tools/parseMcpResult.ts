/**
 * Parse an MCP or adapted CLI tool result into a JSON object.
 *
 * Results come in multiple shapes:
 *   1. `[{type:'text', text:'...'}]` or `[{text:'...'}]`              — content array
 *   2. `{content: [{type:'text', text:'...'}]}` or `{content:[{text}]}` — wrapped content object (MCP / Antigravity)
 *   3. `{type:'text', text:'...'}`                                     — single content block
 *   4. `{stdout:'...', stderr:'...'}`                                  — structured shell output
 *   5. `string`                                                        — raw JSON string (optionally preceded by shell exit banner)
 *   6. already-parsed object                                           — pass-through
 */

const SHELL_COMMAND_BANNER_RE = /^Command exited with code -?\d+\.\s*\r?\n\s*Command output:\r?\n/i;

export function stripShellCommandEnvelope(text: string): string {
    return text.replace(SHELL_COMMAND_BANNER_RE, '').trim();
}

export function extractShellContentText(value: unknown): string | null {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    const text = extractMcpTextPayload(value);
    if (text !== null) {
        const trimmed = text.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    return null;
}

export function parseMcpResult(result: unknown): any {
    const text = extractMcpTextPayload(result);
    if (text !== null) {
        const stripped = stripShellCommandEnvelope(text);
        if (!stripped) return result;
        try {
            return JSON.parse(stripped);
        } catch {
            return result;
        }
    }

    if (typeof result === 'string') {
        const stripped = stripShellCommandEnvelope(result);
        if (!stripped) return result;
        try {
            return JSON.parse(stripped);
        } catch {
            return result;
        }
    }

    return result;
}

function isPlainObject(value: unknown): value is Record<string, any> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function extractMcpTextPayload(value: unknown): string | null {
    if (isPlainObject(value) && Array.isArray(value.content)) {
        return extractTextFromContentArray(value.content);
    }

    if (Array.isArray(value)) {
        return extractTextFromContentArray(value);
    }

    if (isPlainObject(value) && (!value.type || value.type === 'text') && typeof value.text === 'string') {
        return value.text;
    }

    // Shell tools (`Bash`, `CodexBash`, `execute`) wrap stdout text as `{ stdout, stderr }`.
    if (isPlainObject(value) && typeof value.stdout === 'string' && value.stdout.trim().length > 0) {
        return value.stdout;
    }

    return null;
}

function extractTextFromContentArray(blocks: unknown[]): string | null {
    const textParts = blocks
        .map((block) => (
            isPlainObject(block)
            && (!block.type || block.type === 'text')
            && typeof block.text === 'string'
                ? block.text
                : null
        ))
        .filter((value): value is string => typeof value === 'string');
    if (textParts.length === 0) {
        return null;
    }
    return textParts.join('\n');
}
