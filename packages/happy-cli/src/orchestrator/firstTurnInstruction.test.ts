import { describe, expect, it } from 'vitest';
import { getFirstTurnInstruction } from './firstTurnInstruction';

describe('first-turn instruction', () => {
  it('defaults to the Codex/Claude behavior: chat title only, no orchestrator block', () => {
    const instruction = getFirstTurnInstruction({} as NodeJS.ProcessEnv);

    expect(instruction).toContain('# Chat title');
    expect(instruction).not.toContain('# Delegation & Multi-Machine Ops');
  });

  it('supports the Gemini behavior: include delegation guidance when requested', () => {
    const instruction = getFirstTurnInstruction({} as NodeJS.ProcessEnv, {
      includeOrchestrator: true,
    });

    expect(instruction).toContain('# Chat title');
    expect(instruction).toContain('# Delegation & Multi-Machine Ops');
    expect(instruction).toContain('happy context');
    expect(instruction).toContain('happy run read');
  });

  it('returns no first-turn instruction for orchestrator worker sessions', () => {
    const instruction = getFirstTurnInstruction({ HAPPY_ORCH_ONESHOT: '1' } as NodeJS.ProcessEnv, {
      includeOrchestrator: true,
    });

    expect(instruction).toBe('');
  });
});
