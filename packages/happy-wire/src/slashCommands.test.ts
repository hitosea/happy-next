import { describe, expect, it } from 'vitest';
import {
    COMPACT_ARGUMENT_HINT,
    getCompactArgumentHintForAgent,
    getCompactSupportForAgent,
    SlashCommandMetadataSchema,
} from './slashCommands';

describe('slashCommands wire helpers', () => {
    it('classifies /compact capabilities across all 7 agents', () => {
        expect(getCompactSupportForAgent('claude')).toBe('with-args');
        expect(getCompactSupportForAgent('antigravity')).toBe('with-args');
        expect(getCompactSupportForAgent('qoder')).toBe('with-args');
        expect(getCompactSupportForAgent('qodercn')).toBe('with-args');
        expect(getCompactSupportForAgent('codex')).toBe('bare-only');
        expect(getCompactSupportForAgent('deepseek')).toBe('bare-only');
        expect(getCompactSupportForAgent('gemini')).toBe('unsupported');
    });

    it('exposes [instructions] hint only for agents supporting compact arguments', () => {
        expect(getCompactArgumentHintForAgent('claude')).toBe(COMPACT_ARGUMENT_HINT);
        expect(getCompactArgumentHintForAgent('antigravity')).toBe(COMPACT_ARGUMENT_HINT);
        expect(getCompactArgumentHintForAgent('qoder')).toBe(COMPACT_ARGUMENT_HINT);
        expect(getCompactArgumentHintForAgent('qodercn')).toBe(COMPACT_ARGUMENT_HINT);
        expect(getCompactArgumentHintForAgent('codex')).toBeUndefined();
        expect(getCompactArgumentHintForAgent('deepseek')).toBeUndefined();
        expect(getCompactArgumentHintForAgent('gemini')).toBeUndefined();
    });

    it('parses SlashCommandMetadata with argumentHint and supportsArguments', () => {
        const parsed = SlashCommandMetadataSchema.parse({
            name: 'compact',
            description: 'Compact conversation history',
            argumentHint: '[instructions]',
            supportsArguments: true,
            kind: 'command',
            scope: 'SYSTEM',
        });
        expect(parsed.argumentHint).toBe('[instructions]');
        expect(parsed.supportsArguments).toBe(true);
    });
});
