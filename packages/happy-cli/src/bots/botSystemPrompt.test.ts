import { describe, expect, it } from 'vitest';
import { getBotSystemPrompt } from './botSystemPrompt';
import { getBaseSystemPrompt } from '@/orchestrator/prompt';

describe('getBotSystemPrompt', () => {
    it('returns null for ordinary non-Bot sessions (zero extra context)', () => {
        expect(getBotSystemPrompt({} as NodeJS.ProcessEnv)).toBeNull();
        const normalBase = getBaseSystemPrompt({} as NodeJS.ProcessEnv);
        expect(normalBase).not.toContain('Happy Bot Mode');
    });

    it('appends full Bot Mode guidance when HAPPY_BOT_ID is present', () => {
        const env = {
            HAPPY_BOT_ID: 'bot-123',
            HAPPY_BOT_SLUG: 'scout',
            HAPPY_BOT_RUN_MODE: 'normal',
        } as unknown as NodeJS.ProcessEnv;

        const block = getBotSystemPrompt(env);
        expect(block).toContain('# Happy Bot Mode');
        expect(block).toContain('@scout');
        expect(block).toContain('bot_memory(action="read", target="soul")');
        expect(block).toContain('bot_ask_user');
        expect(block).toContain('<quoted_session_data>');
        expect(block).toContain('NO_REPLY');

        const base = getBaseSystemPrompt(env);
        expect(base).toContain('# Happy Bot Mode');
    });

    it('tailors instructions for look_around and tidy_up background run modes', () => {
        const patrol = getBotSystemPrompt({
            HAPPY_BOT_ID: 'bot-123',
            HAPPY_BOT_SLUG: 'nova',
            HAPPY_BOT_RUN_MODE: 'look_around',
        } as unknown as NodeJS.ProcessEnv);
        expect(patrol).toContain('Look around');
        expect(patrol).toContain('read-only');

        const tidy = getBotSystemPrompt({
            HAPPY_BOT_ID: 'bot-123',
            HAPPY_BOT_SLUG: 'nova',
            HAPPY_BOT_RUN_MODE: 'tidy_up',
        } as unknown as NodeJS.ProcessEnv);
        expect(tidy).toContain('Tidy-up');
        expect(tidy).toContain('<memory_patch>');
    });
});
