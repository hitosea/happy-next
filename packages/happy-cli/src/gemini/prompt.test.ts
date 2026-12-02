import { describe, expect, it } from 'vitest';
import { buildGeminiFirstTurnPrompt, buildGeminiTurnPrompt } from './prompt';

describe('buildGeminiFirstTurnPrompt', () => {
  it('puts system-like guidance before the user message', () => {
    expect(buildGeminiFirstTurnPrompt({
      appendSystemPrompt: '# Options',
      firstTurnInstruction: '# Chat title\n\n# Orchestrator',
      userMessage: 'Please fix the bug',
    })).toBe('# Options\n\n# Chat title\n\n# Orchestrator\n\nPlease fix the bug');
  });

  it('omits empty optional guidance', () => {
    expect(buildGeminiFirstTurnPrompt({
      appendSystemPrompt: '',
      firstTurnInstruction: null,
      userMessage: 'hello',
    })).toBe('hello');
  });
});

describe('buildGeminiTurnPrompt', () => {
  it('injects full guidance ahead of resume/history context on a new session and clears needsSessionGuidance', () => {
    const result = buildGeminiTurnPrompt({
      userMessage: 'Continue work',
      needsSessionGuidance: true,
      appliedAppendSystemPrompt: undefined,
      appendSystemPrompt: '# Options',
      firstTurnInstruction: '# Chat title',
      historyContext: '[History]\n',
    });

    expect(result).toEqual({
      prompt: '# Options\n\n# Chat title\n\n[History]\nContinue work',
      nextNeedsSessionGuidance: false,
      nextAppliedAppendSystemPrompt: '# Options',
    });
  });

  it('sends only the user message on subsequent turns when appendSystemPrompt is unchanged', () => {
    const result = buildGeminiTurnPrompt({
      userMessage: 'Next step',
      needsSessionGuidance: false,
      appliedAppendSystemPrompt: '# Options',
      appendSystemPrompt: '# Options',
      firstTurnInstruction: '# Chat title',
    });

    expect(result).toEqual({
      prompt: 'Next step',
      nextNeedsSessionGuidance: false,
      nextAppliedAppendSystemPrompt: '# Options',
    });
  });

  it('injects appendSystemPrompt on a later turn when it first arrives or changes (e.g. App takeover after scheduled task or DooTask binding)', () => {
    const afterScheduled = buildGeminiTurnPrompt({
      userMessage: 'Run nightly check',
      needsSessionGuidance: true,
      appliedAppendSystemPrompt: undefined,
      appendSystemPrompt: undefined,
      firstTurnInstruction: '# Chat title',
    });
    expect(afterScheduled.nextAppliedAppendSystemPrompt).toBeUndefined();

    const appTakeover = buildGeminiTurnPrompt({
      userMessage: 'Give me next steps',
      needsSessionGuidance: afterScheduled.nextNeedsSessionGuidance,
      appliedAppendSystemPrompt: afterScheduled.nextAppliedAppendSystemPrompt,
      appendSystemPrompt: '# Options\n\n# DooTask',
      firstTurnInstruction: '# Chat title',
    });

    expect(appTakeover).toEqual({
      prompt: '# Options\n\n# DooTask\n\nGive me next steps',
      nextNeedsSessionGuidance: false,
      nextAppliedAppendSystemPrompt: '# Options\n\n# DooTask',
    });
  });
});
