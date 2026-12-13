import { afterEach, describe, expect, it } from 'vitest';
import {
  addOrchestratorSlashCommands,
  expandOrchestratorSlashCommand,
  ORCHESTRATOR_SLASH_COMMANDS,
} from './slashCommands';

afterEach(() => {
  delete process.env.HAPPY_SUBSESSION_PARENT_ID;
  delete process.env.HAPPY_SUBSESSION_DEPTH;
});

describe('orchestrator slash commands', () => {
  it('adds the single unified /orchestrator entry without dropping existing capabilities', () => {
    const capabilities = addOrchestratorSlashCommands({
      tools: ['Bash'],
      slashCommands: ['clear'],
      slashCommandMetadata: [{ name: 'clear', kind: 'command', scope: 'SYSTEM' }],
    });

    expect(capabilities.tools).toEqual(['Bash']);
    expect(capabilities.slashCommands).toEqual(['clear', ...ORCHESTRATOR_SLASH_COMMANDS]);
    expect(capabilities.slashCommandMetadata).toEqual([
      { name: 'clear', kind: 'command', scope: 'SYSTEM' },
      expect.objectContaining({ name: 'orchestrator', kind: 'skill', scope: 'SYSTEM' }),
    ]);
  });

  it('omits /orchestrator at the subsession depth limit but keeps it one level above', () => {
    process.env.HAPPY_SUBSESSION_PARENT_ID = 'parent';

    process.env.HAPPY_SUBSESSION_DEPTH = '1';
    expect(addOrchestratorSlashCommands({ slashCommands: ['clear'] }).slashCommands).toEqual([
      'clear',
      ...ORCHESTRATOR_SLASH_COMMANDS,
    ]);

    process.env.HAPPY_SUBSESSION_DEPTH = '2';
    const atLimit = addOrchestratorSlashCommands({ slashCommands: ['clear'] });
    expect(atLimit.slashCommands).toEqual(['clear']);
    expect(atLimit.slashCommandMetadata).toBeUndefined();
  });

  it('expands /orchestrator with or without a task into delegation prompts', () => {
    const withTask = expandOrchestratorSlashCommand('/orchestrator fix the failing test');
    expect(withTask?.name).toBe('orchestrator');
    expect(withTask?.prompt).toContain('fix the failing test');
    expect(withTask?.prompt).toContain('happy subsession');
    expect(withTask?.prompt).not.toContain('dependency pipeline');

    const bare = expandOrchestratorSlashCommand('/orchestrator');
    expect(bare?.name).toBe('orchestrator');
    expect(bare?.prompt).toContain('ask the user what to delegate');
  });

  it('ignores non-orchestrator and legacy per-provider slash commands', () => {
    expect(expandOrchestratorSlashCommand('/clear')).toBeNull();
    expect(expandOrchestratorSlashCommand('/orchestrator:codex fix the failing test')).toBeNull();
  });
});
