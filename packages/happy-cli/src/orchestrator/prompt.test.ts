import { describe, expect, it } from 'vitest';
import {
  canDelegateSubsessions,
  getBaseSystemPrompt,
  getPlatformCliInstruction,
} from './prompt';

describe('base system prompt', () => {
  it('builds chat title, file sharing and the platform CLI; no delegation block anywhere', () => {
    const base = getBaseSystemPrompt({} as NodeJS.ProcessEnv);

    expect(base).toContain('# Chat title');
    expect(base).toContain('# Showing images and files');
    expect(base).toContain('# Happy Platform CLI');
    expect(base).toContain('happy subsession');
    expect(base).toContain('happy emulator');
    expect(base).toContain('happy notify --help');
    expect(base).not.toContain('# Delegation & Multi-Machine Ops');
  });

  it('omits the chat title when requested', () => {
    const base = getBaseSystemPrompt({} as NodeJS.ProcessEnv, { includeChatTitle: false });

    expect(base).not.toContain('# Chat title');
    expect(base).toContain('# Showing images and files');
    expect(base).toContain('# Happy Platform CLI');
  });

  it('keeps the subsession line for controllers and removes it at the depth limit', () => {
    const depth1 = {
      HAPPY_SUBSESSION_PARENT_ID: 'parent',
      HAPPY_SUBSESSION_DEPTH: '1',
    } as NodeJS.ProcessEnv;
    const depth2 = { ...depth1, HAPPY_SUBSESSION_DEPTH: '2' };

    expect(canDelegateSubsessions(depth1)).toBe(true);
    expect(canDelegateSubsessions(depth2)).toBe(false);

    const atDepth1 = getBaseSystemPrompt(depth1);
    expect(atDepth1.toLowerCase()).toContain('happy subsession');

    const atDepth2 = getBaseSystemPrompt(depth2);
    expect(atDepth2.toLowerCase()).not.toContain('subsession');
    expect(atDepth2).toContain('# Happy Platform CLI');
    expect(atDepth2).toContain('happy exec');
    expect(atDepth2).toContain('happy schedule');
  });

  it('removes the subsession mention from the platform CLI at the depth limit', () => {
    const depth2 = {
      HAPPY_SUBSESSION_PARENT_ID: 'parent',
      HAPPY_SUBSESSION_DEPTH: '2',
    } as NodeJS.ProcessEnv;

    expect(getPlatformCliInstruction(depth2).toLowerCase()).not.toContain('subsession');
  });
});
