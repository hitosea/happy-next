import { describe, expect, it } from 'vitest';
import {
  buildFirstTurnToolingInstruction,
  getBaseSystemPrompt,
  getOrchestratorToolsInstruction,
  isOrchestratorWorkerSession,
  shouldEnableOrchestratorTools,
} from './prompt';

describe('orchestrator prompt helpers', () => {
  it('detects worker session from oneshot marker', () => {
    expect(isOrchestratorWorkerSession({ HAPPY_ORCH_ONESHOT: '1' } as NodeJS.ProcessEnv)).toBe(true);
    expect(isOrchestratorWorkerSession({ HAPPY_ORCH_EXECUTION_ID: 'exec_1' } as NodeJS.ProcessEnv)).toBe(true);
    expect(isOrchestratorWorkerSession({} as NodeJS.ProcessEnv)).toBe(false);
  });

  it('enables orchestrator tools for non-worker sessions', () => {
    expect(shouldEnableOrchestratorTools({} as NodeJS.ProcessEnv)).toBe(true);
    expect(shouldEnableOrchestratorTools({
      HAPPY_ORCH_ONESHOT: '1',
    } as NodeJS.ProcessEnv)).toBe(false);
  });

  it('only returns orchestrator instructions for controller sessions', () => {
    const controller = getOrchestratorToolsInstruction({} as NodeJS.ProcessEnv);
    expect(controller).toContain('# Delegation & Multi-Machine Ops');
    expect(controller).toContain('happy context');
    expect(controller).toContain('happy subsession');
    expect(controller).toContain('happy exec');
    expect(controller).toContain('happy transfer');

    const worker = getOrchestratorToolsInstruction({ HAPPY_ORCH_ONESHOT: '1' } as NodeJS.ProcessEnv);
    expect(worker).toBeNull();
  });

  it('returns chat-title base for controllers; orchestrator only when requested', () => {
    const controller = getBaseSystemPrompt({} as NodeJS.ProcessEnv);
    expect(controller).toContain('# Chat title');
    expect(controller).not.toContain('# Delegation & Multi-Machine Ops');

    const withOrchestrator = getBaseSystemPrompt({} as NodeJS.ProcessEnv, { includeOrchestrator: true });
    expect(withOrchestrator).toContain('# Chat title');
    expect(withOrchestrator).toContain('# Delegation & Multi-Machine Ops');

    const withoutTitle = getBaseSystemPrompt({} as NodeJS.ProcessEnv, { includeOrchestrator: true, includeChatTitle: false });
    expect(withoutTitle).not.toContain('# Chat title');
    expect(withoutTitle).toContain('# Showing images and files');
    expect(withoutTitle).toContain('# Delegation & Multi-Machine Ops');

    const worker = getBaseSystemPrompt({ HAPPY_ORCH_ONESHOT: '1' } as NodeJS.ProcessEnv);
    expect(worker).toBeNull();
  });

  it('appends orchestrator instructions onto first-turn base instruction', () => {
    const combined = buildFirstTurnToolingInstruction('change_title', {} as NodeJS.ProcessEnv);
    expect(combined).toContain('change_title');
    expect(combined).toContain('# Delegation & Multi-Machine Ops');
    expect(combined).toContain('happy context');

    const workerCombined = buildFirstTurnToolingInstruction('change_title', { HAPPY_ORCH_ONESHOT: '1' } as NodeJS.ProcessEnv);
    expect(workerCombined).toBe('change_title');
  });
});
