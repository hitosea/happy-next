import { describe, expect, it } from 'vitest';
import {
  DeepSeekContextUsageTracker,
  parseDeepSeekCompactCommand,
  parseDeepSeekContextUsage,
  parseDeepSeekPlanCommand,
} from './runDeepSeek';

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

describe('parseDeepSeekContextUsage', () => {
  it('accepts positive finite used and size and rejects non-positive payloads', () => {
    expect(parseDeepSeekContextUsage({ used: 4096, size: 128000 })).toEqual({ used: 4096, size: 128000 });
    expect(parseDeepSeekContextUsage({ used: 0, size: 128000 })).toBeNull();
    expect(parseDeepSeekContextUsage({ used: -5, size: 128000 })).toBeNull();
    expect(parseDeepSeekContextUsage({ used: 100, size: 0 })).toBeNull();
    expect(parseDeepSeekContextUsage(null)).toBeNull();
  });
});

describe('DeepSeekContextUsageTracker', () => {
  it('emits per model step on changes, ignores non-positive updates, and deduplicates turn-end flush', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new DeepSeekContextUsageTracker((usage) => sent.push(usage));

    expect(tracker.handleUsageUpdate({ used: 0, size: 128000 }, false)).toBe(false);
    expect(tracker.handleUsageUpdate({ used: 2000, size: 128000 }, false)).toBe(true);
    expect(tracker.handleUsageUpdate({ used: 0, size: 128000 }, false)).toBe(false);
    expect(tracker.contextUsage).toEqual({ used: 2000, size: 128000 });
    expect(tracker.handleUsageUpdate({ used: 2000, size: 128000 }, false)).toBe(false);
    expect(tracker.handleUsageUpdate({ used: 5500, size: 128000 }, false)).toBe(true);
    expect(tracker.sendIfChanged()).toBe(false);

    expect(sent).toEqual([
      { used: 2000, size: 128000 },
      { used: 5500, size: 128000 },
    ]);
  });

  it('skips live pushes while compacting and coordinates cleanly with manual and auto compaction', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new DeepSeekContextUsageTracker((usage) => sent.push(usage));

    tracker.handleUsageUpdate({ used: 90000, size: 128000 }, false);
    // During compaction, pre-compaction usage_update must not emit live
    expect(tracker.handleUsageUpdate({ used: 92000, size: 128000 }, true)).toBe(false);
    expect(sent).toEqual([{ used: 90000, size: 128000 }]);

    // Compaction ends with exact usedTokens; flush emits after Compaction completed
    const postCompact = { used: 6000, size: 128000 };
    tracker.preparePostCompactionUsage(postCompact);
    // Even if turn end ran before async flush, preparePostCompactionUsage avoids duplicate
    expect(tracker.sendIfChanged()).toBe(false);
    tracker.sendPostCompactionUsage(postCompact);
    expect(tracker.sendIfChanged()).toBe(false);

    // Subsequent model step emits normally
    expect(tracker.handleUsageUpdate({ used: 8500, size: 128000 }, false)).toBe(true);

    expect(sent).toEqual([
      { used: 90000, size: 128000 },
      { used: 6000, size: 128000 },
      { used: 8500, size: 128000 },
    ]);
  });

  it('recovers latest step reading at turn end if async auto-compaction flush runs after a newer step', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new DeepSeekContextUsageTracker((usage) => sent.push(usage));

    const postCompact = { used: 6000, size: 128000 };
    tracker.preparePostCompactionUsage(postCompact);
    // Newer step arrives before async flush completes
    expect(tracker.handleUsageUpdate({ used: 8500, size: 128000 }, false)).toBe(true);
    // Async flush completes and emits postCompact after Compaction completed
    tracker.sendPostCompactionUsage(postCompact);
    // Turn-end finally detects contextUsage (8500) !== lastSent (6000) and re-emits 8500
    expect(tracker.sendIfChanged()).toBe(true);

    expect(sent).toEqual([
      { used: 8500, size: 128000 },
      { used: 6000, size: 128000 },
      { used: 8500, size: 128000 },
    ]);
  });

  it('resets state on compaction without usedTokens and on /clear or backend restart', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new DeepSeekContextUsageTracker((usage) => sent.push(usage));

    tracker.handleUsageUpdate({ used: 4000, size: 128000 }, false);
    tracker.preparePostCompactionUsage(null);
    expect(tracker.contextUsage).toBeNull();
    expect(tracker.lastSentContextUsage).toBeNull();
    expect(tracker.sendIfChanged()).toBe(false);

    // Next identical value emits because lastSent was cleared
    expect(tracker.handleUsageUpdate({ used: 4000, size: 128000 }, false)).toBe(true);
    tracker.reset();
    expect(tracker.handleUsageUpdate({ used: 4000, size: 128000 }, false)).toBe(true);

    expect(sent).toEqual([
      { used: 4000, size: 128000 },
      { used: 4000, size: 128000 },
      { used: 4000, size: 128000 },
    ]);
  });
});
