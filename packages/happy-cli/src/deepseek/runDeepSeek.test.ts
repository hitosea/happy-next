import { describe, expect, it } from 'vitest';
import { parseDeepSeekCompactCommand, parseDeepSeekPlanCommand } from './runDeepSeek';

describe('parseDeepSeekCompactCommand', () => {
  it('parses bare /compact with optional surrounding whitespace', () => {
    expect(parseDeepSeekCompactCommand('/compact')).toEqual({ args: null });
    expect(parseDeepSeekCompactCommand('  /compact  ')).toEqual({ args: null });
  });

  it('captures arguments separated by spaces, tabs, or newlines so callers can reject them', () => {
    expect(parseDeepSeekCompactCommand('/compact focus on tests')).toEqual({ args: 'focus on tests' });
    expect(parseDeepSeekCompactCommand('/compact\tkeep summary short')).toEqual({ args: 'keep summary short' });
    expect(parseDeepSeekCompactCommand('/compact\nline two')).toEqual({ args: 'line two' });
  });

  it('ignores non-matching commands and ordinary prompts', () => {
    expect(parseDeepSeekCompactCommand('/compaction')).toBeNull();
    expect(parseDeepSeekCompactCommand('please /compact this')).toBeNull();
    expect(parseDeepSeekCompactCommand('/clear')).toBeNull();
    expect(parseDeepSeekCompactCommand('')).toBeNull();
  });
});

describe('parseDeepSeekPlanCommand', () => {
  it('parses enter, exit, and prompted /plan forms', () => {
    expect(parseDeepSeekPlanCommand('/plan')).toEqual({ action: 'enter', prompt: null });
    expect(parseDeepSeekPlanCommand('/plan off')).toEqual({ action: 'exit', prompt: null });
    expect(parseDeepSeekPlanCommand('/plan design compaction')).toEqual({ action: 'enter', prompt: 'design compaction' });
    expect(parseDeepSeekPlanCommand('/planner')).toBeNull();
  });
});
