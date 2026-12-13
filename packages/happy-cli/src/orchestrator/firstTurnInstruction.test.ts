import { describe, expect, it } from 'vitest';
import { getFirstTurnInstruction } from './firstTurnInstruction';

describe('first-turn instruction', () => {
  it('returns the Happy base prompt with no delegation block', () => {
    const instruction = getFirstTurnInstruction({} as NodeJS.ProcessEnv);

    expect(instruction).toContain('# Chat title');
    expect(instruction).toContain('# Happy Platform CLI');
    expect(instruction).not.toContain('# Delegation & Multi-Machine Ops');
  });

  it('omits the chat title for a continued session', () => {
    const instruction = getFirstTurnInstruction({} as NodeJS.ProcessEnv, { includeChatTitle: false });

    expect(instruction).not.toContain('# Chat title');
    expect(instruction).toContain('# Happy Platform CLI');
  });
});
