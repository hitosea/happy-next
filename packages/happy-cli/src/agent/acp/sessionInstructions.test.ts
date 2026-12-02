import { describe, expect, it } from 'vitest';
import {
  buildAcpFirstTurnPrompt,
  composeAcpSystemPrompt,
  planAcpSystemPromptRestart,
  APPEND_SYSTEM_PROMPT_ENV,
  resolveAppendSystemPromptUpdate,
  stripAcpSessionInstructions,
  takeSpawnAppendSystemPrompt,
} from './sessionInstructions';

describe('composeAcpSystemPrompt', () => {
  it('joins non-empty trimmed instruction parts with blank lines', () => {
    expect(composeAcpSystemPrompt({
      appendSystemPrompt: '  # Options\nRule  ',
      firstTurnInstruction: '  # Chat title  ',
    })).toBe('# Options\nRule\n\n# Chat title');
  });

  it('returns undefined when all instruction parts are blank or missing', () => {
    expect(composeAcpSystemPrompt({ appendSystemPrompt: null, firstTurnInstruction: '   ' })).toBeUndefined();
    expect(composeAcpSystemPrompt({})).toBeUndefined();
  });
});

describe('resolveAppendSystemPromptUpdate', () => {
  it('replaces with non-blank appendSystemPrompt when explicitly present in meta', () => {
    expect(resolveAppendSystemPromptUpdate(undefined, { appendSystemPrompt: '# Options' })).toBe('# Options');
    expect(resolveAppendSystemPromptUpdate('# Options', { appendSystemPrompt: '# Options\n\n# DooTask' })).toBe('# Options\n\n# DooTask');
  });

  it('resets to undefined when meta explicitly sets null or blank string', () => {
    expect(resolveAppendSystemPromptUpdate('# Options', { appendSystemPrompt: null })).toBeUndefined();
    expect(resolveAppendSystemPromptUpdate('# Options', { appendSystemPrompt: '   ' })).toBeUndefined();
  });

  it('keeps the existing prompt when meta omits appendSystemPrompt (scheduled task / orchestrator callback)', () => {
    expect(resolveAppendSystemPromptUpdate('# Options', {})).toBe('# Options');
    expect(resolveAppendSystemPromptUpdate('# Options', undefined)).toBe('# Options');
    expect(resolveAppendSystemPromptUpdate(undefined, {})).toBeUndefined();
  });
});

describe('takeSpawnAppendSystemPrompt', () => {
  it('returns the spawn-time prompt and removes it from the environment', () => {
    const env: NodeJS.ProcessEnv = { [APPEND_SYSTEM_PROMPT_ENV]: '# Options' };
    expect(takeSpawnAppendSystemPrompt(env)).toBe('# Options');
    expect(env[APPEND_SYSTEM_PROMPT_ENV]).toBeUndefined();
  });

  it('returns undefined when the variable is missing or blank', () => {
    expect(takeSpawnAppendSystemPrompt({})).toBeUndefined();
    expect(takeSpawnAppendSystemPrompt({ [APPEND_SYSTEM_PROMPT_ENV]: '  ' })).toBeUndefined();
  });
});

describe('planAcpSystemPromptRestart', () => {
  it('restarts without resume when a freshly pre-warmed empty session receives appendSystemPrompt', () => {
    expect(planAcpSystemPromptRestart({
      hasBackend: true,
      appliedSystemPrompt: '# Chat title',
      targetSystemPrompt: '# Options\n\n# Chat title',
      hasSessionHistory: false,
      currentSessionId: 'empty-warm-session',
    })).toEqual({ shouldRestart: true, resumeSessionId: undefined });
  });

  it('does not restart when appliedSystemPrompt already matches targetSystemPrompt', () => {
    expect(planAcpSystemPromptRestart({
      hasBackend: true,
      appliedSystemPrompt: '# Options\n\n# Chat title',
      targetSystemPrompt: '# Options\n\n# Chat title',
      hasSessionHistory: true,
      currentSessionId: 'sess-1',
    })).toEqual({ shouldRestart: false, resumeSessionId: undefined });
  });

  it('restarts with resumeSessionId when a resumed or active session receives updated appendSystemPrompt', () => {
    expect(planAcpSystemPromptRestart({
      hasBackend: true,
      appliedSystemPrompt: '# Chat title',
      targetSystemPrompt: '# Options\n\n# DooTask\n\n# Chat title',
      hasSessionHistory: true,
      currentSessionId: 'sess-1',
    })).toEqual({ shouldRestart: true, resumeSessionId: 'sess-1' });
  });

  it('does not restart when no backend is running (e.g. after /clear)', () => {
    expect(planAcpSystemPromptRestart({
      hasBackend: false,
      appliedSystemPrompt: undefined,
      targetSystemPrompt: '# Options\n\n# Chat title',
      hasSessionHistory: false,
      currentSessionId: null,
    })).toEqual({ shouldRestart: false, resumeSessionId: undefined });
  });
});

describe('Qoder first-turn prompt', () => {
  it('appends the guidance after the user message so qodercli keeps it in the replayed history', () => {
    const prompt = buildAcpFirstTurnPrompt({ userMessage: 'Fix the bug', appendSystemPrompt: 'System', firstTurnInstruction: 'Set a title' });
    expect(prompt).toBe('Fix the bug\n\n<happy-session-instructions>\nSystem\n\nSet a title\n</happy-session-instructions>');
  });

  it('sends the user message unchanged when there is no guidance', () => {
    expect(buildAcpFirstTurnPrompt({ userMessage: 'Fix the bug', appendSystemPrompt: null, firstTurnInstruction: '' })).toBe('Fix the bug');
  });

  it('strips the guidance back to the user message', () => {
    const prompt = buildAcpFirstTurnPrompt({ userMessage: 'Fix the bug', firstTurnInstruction: 'Set a title' });
    expect(stripAcpSessionInstructions(prompt)).toBe('Fix the bug');
    expect(stripAcpSessionInstructions('Plain message')).toBe('Plain message');
  });
});
