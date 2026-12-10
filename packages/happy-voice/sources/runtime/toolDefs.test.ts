import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isKnownTool, TOOL_DEFINITIONS } from './toolDefs';

describe('happy-voice toolDefs', () => {
    it('defines unique valid OpenAI function tools including Phase 3 Bot tools', () => {
        const names = TOOL_DEFINITIONS.map((tool) => tool.function.name);
        expect(new Set(names).size).toBe(names.length);
        expect(names).toHaveLength(15);

        expect(isKnownTool('listBots')).toBe(true);
        expect(isKnownTool('handoffSessionToBot')).toBe(true);
        expect(isKnownTool('answerBotAsk')).toBe(true);
        expect(isKnownTool('nonExistentTool')).toBe(false);
    });

    it('declares valid parameter schemas for Bot remote-control tools', () => {
        const handoff = TOOL_DEFINITIONS.find((t) => t.function.name === 'handoffSessionToBot');
        expect(handoff?.function.parameters).toMatchObject({
            type: 'object',
            required: ['action'],
            additionalProperties: false,
        });

        const answer = TOOL_DEFINITIONS.find((t) => t.function.name === 'answerBotAsk');
        expect(answer?.function.parameters).toMatchObject({
            type: 'object',
            additionalProperties: false,
        });
    });

    it('documents all Bot tools in voice-agent.system.txt', () => {
        const promptPath = resolve(import.meta.dirname, '../../prompts/voice-agent.system.txt');
        const prompt = readFileSync(promptPath, 'utf8');
        expect(prompt).toContain('listBots');
        expect(prompt).toContain('handoffSessionToBot');
        expect(prompt).toContain('answerBotAsk');
    });
});
