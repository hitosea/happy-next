import type { SessionNotification } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
  AntigravityCompactionCoordinator,
  AntigravityContextUsageTracker,
  extractReplayedAntigravityContextUsage,
  parseAntigravityContextUsage,
} from './runAntigravity';
import type { AntigravityTranscriptStep } from './transcript';

function usageUpdate(used: unknown, size: unknown): SessionNotification['update'] {
  return { sessionUpdate: 'usage_update', used, size } as unknown as SessionNotification['update'];
}

describe('parseAntigravityContextUsage', () => {
  it('accepts positive finite used and size', () => {
    expect(parseAntigravityContextUsage({ used: 1200, size: 200000 })).toEqual({ used: 1200, size: 200000 });
  });

  it('rejects non-positive, non-finite, or malformed payloads', () => {
    expect(parseAntigravityContextUsage({ used: 0, size: 200000 })).toBeNull();
    expect(parseAntigravityContextUsage({ used: -10, size: 200000 })).toBeNull();
    expect(parseAntigravityContextUsage({ used: 100, size: 0 })).toBeNull();
    expect(parseAntigravityContextUsage({ used: 100, size: -1 })).toBeNull();
    expect(parseAntigravityContextUsage({ used: Number.NaN, size: 200000 })).toBeNull();
    expect(parseAntigravityContextUsage({ used: 100, size: Number.POSITIVE_INFINITY })).toBeNull();
    expect(parseAntigravityContextUsage(null)).toBeNull();
    expect(parseAntigravityContextUsage(undefined)).toBeNull();
  });
});

describe('extractReplayedAntigravityContextUsage', () => {
  it('returns the last valid usage_update in reverse order', () => {
    const replayed: SessionNotification['update'][] = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
      usageUpdate(1000, 100000),
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } },
      usageUpdate(4200, 100000),
      usageUpdate(0, 100000),
    ];

    expect(extractReplayedAntigravityContextUsage(replayed)).toEqual({ used: 4200, size: 100000 });
  });

  it('returns null when replayed updates contain no valid usage_update', () => {
    const replayed: SessionNotification['update'][] = [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hi' } },
      usageUpdate(0, 100000),
      usageUpdate(500, 0),
    ];

    expect(extractReplayedAntigravityContextUsage(replayed)).toBeNull();
    expect(extractReplayedAntigravityContextUsage([])).toBeNull();
  });
});

describe('AntigravityContextUsageTracker', () => {
  it('emits per model step on changes, deduplicates repeats, and skips duplicate at turn end', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    expect(tracker.handleUsageUpdate({ used: 1000, size: 100000 }, false)).toBe(true);
    expect(tracker.handleUsageUpdate({ used: 1000, size: 100000 }, false)).toBe(false);
    expect(tracker.handleUsageUpdate({ used: 2500, size: 100000 }, false)).toBe(true);
    expect(tracker.handleUsageUpdate({ used: 2500, size: 200000 }, false)).toBe(true);
    // Turn end finally: already sent, must not duplicate
    expect(tracker.sendIfChanged()).toBe(false);

    expect(sent).toEqual([
      { used: 1000, size: 100000 },
      { used: 2500, size: 100000 },
      { used: 2500, size: 200000 },
    ]);
  });

  it('ignores used <= 0 or size <= 0 without clobbering an existing positive reading', () => {
    const send = vi.fn();
    const tracker = new AntigravityContextUsageTracker(send);

    expect(tracker.handleUsageUpdate({ used: 0, size: 100000 }, false)).toBe(false);
    expect(tracker.contextUsage).toBeNull();
    expect(send).not.toHaveBeenCalled();

    expect(tracker.handleUsageUpdate({ used: 3200, size: 100000 }, false)).toBe(true);
    expect(tracker.handleUsageUpdate({ used: 0, size: 100000 }, false)).toBe(false);
    expect(tracker.handleUsageUpdate({ used: 3500, size: 0 }, false)).toBe(false);
    expect(tracker.contextUsage).toEqual({ used: 3200, size: 100000 });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('suppresses live emission while compacting and clears lastSent on reset', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    tracker.handleUsageUpdate({ used: 50000, size: 100000 }, false);
    // Standalone /compact in flight: pre-compaction usage_update must not emit live
    expect(tracker.handleUsageUpdate({ used: 52000, size: 100000 }, true)).toBe(false);
    expect(sent).toEqual([{ used: 50000, size: 100000 }]);

    // Standalone /compact succeeded: reset clears both current and lastSent
    tracker.reset();
    expect(tracker.contextUsage).toBeNull();
    expect(tracker.lastSentContextUsage).toBeNull();
    expect(tracker.sendIfChanged()).toBe(false);

    // Next turn emits even if usage happens to match a pre-compaction value
    expect(tracker.handleUsageUpdate({ used: 50000, size: 100000 }, false)).toBe(true);
    expect(sent).toEqual([
      { used: 50000, size: 100000 },
      { used: 50000, size: 100000 },
    ]);
  });

  it('flushes deferred usage at turn end when compaction failed without reset', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    tracker.handleUsageUpdate({ used: 50000, size: 100000 }, false);
    expect(tracker.handleUsageUpdate({ used: 52000, size: 100000 }, true)).toBe(false);
    // Compaction failed -> !shouldResetContextUsage -> turn end flushes the updated reading
    expect(tracker.sendIfChanged()).toBe(true);
    expect(tracker.sendIfChanged()).toBe(false);

    expect(sent).toEqual([
      { used: 50000, size: 100000 },
      { used: 52000, size: 100000 },
    ]);
  });

  it('restores and emits replayed context usage after session/load without later duplication', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    const replayed: SessionNotification['update'][] = [
      usageUpdate(1500, 100000),
      usageUpdate(8400, 100000),
    ];

    expect(tracker.initFromReplayed(replayed)).toEqual({ used: 8400, size: 100000 });
    expect(tracker.sendIfChanged()).toBe(true);
    expect(tracker.handleUsageUpdate({ used: 8400, size: 100000 }, false)).toBe(false);
    expect(tracker.handleUsageUpdate({ used: 9100, size: 100000 }, false)).toBe(true);

    expect(sent).toEqual([
      { used: 8400, size: 100000 },
      { used: 9100, size: 100000 },
    ]);
  });

  it('suppresses only the 1st stale usage_update in /compact <follow-up> and streams 2nd+ live', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    tracker.handleUsageUpdate({ used: 300000, size: 1000000 }, false);
    tracker.beginTurn();

    // 1st usage_update during /compact: stale pre-compaction summary call -> suppressed
    expect(tracker.handleUsageUpdate({ used: 305000, size: 1000000 }, true)).toBe(false);
    // 2nd usage_update in the same turn: post-compaction follow-up step -> emitted immediately
    expect(tracker.handleUsageUpdate({ used: 70000, size: 1000000 }, true)).toBe(true);
    // Subsequent step -> emitted immediately
    expect(tracker.handleUsageUpdate({ used: 74000, size: 1000000 }, false)).toBe(true);

    expect(sent).toEqual([
      { used: 300000, size: 1000000 },
      { used: 70000, size: 1000000 },
      { used: 74000, size: 1000000 },
    ]);
  });

  it('afterCompactionCompleted clears stale usage, or re-emits a fresh post-compaction reading', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    // Case A: still holding stale 1st reading when Compaction completed fires -> reset to null
    tracker.beginTurn();
    tracker.handleUsageUpdate({ used: 305000, size: 1000000 }, true);
    expect(tracker.afterCompactionCompleted()).toBe(false);
    expect(tracker.contextUsage).toBeNull();
    expect(tracker.sendIfChanged()).toBe(false);

    // Case B: fresh post-compaction 2nd reading arrived before Compaction completed -> re-emit after reset
    tracker.beginTurn();
    tracker.handleUsageUpdate({ used: 305000, size: 1000000 }, true);
    tracker.handleUsageUpdate({ used: 70000, size: 1000000 }, true);
    expect(sent).toEqual([{ used: 70000, size: 1000000 }]);
    expect(tracker.afterCompactionCompleted()).toBe(true);
    expect(sent).toEqual([
      { used: 70000, size: 1000000 },
      { used: 70000, size: 1000000 },
    ]);

    // Case C: allowReemit === false forces reset even if a reading was promoted earlier
    sent.length = 0;
    tracker.beginTurn();
    tracker.handleUsageUpdate({ used: 145000, size: 1000000 }, true);
    tracker.handleUsageUpdate({ used: 135893, size: 1000000 }, true);
    expect(sent).toEqual([{ used: 135893, size: 1000000 }]);
    expect(tracker.afterCompactionCompleted({ allowReemit: false })).toBe(false);
    expect(tracker.contextUsage).toBeNull();
    expect(sent).toEqual([{ used: 135893, size: 1000000 }]);
  });

  it('does not re-emit pre-compaction usage after standalone /compact with model switch on wake', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    // Standalone /compact starts on a hibernated non-default-model session
    tracker.beginTurn({ allowPostCompactionInTurn: false });
    // startBackend() resets tracker state mid-turn without clearing allowPostCompactionInTurn
    tracker.reset();

    // 1. Pre-prompt usage_update triggered by setSessionConfigOption('model', ...) during MCP wait
    expect(tracker.handleUsageUpdate({ used: 131824, size: 1000000 }, true, { promptDispatched: false })).toBe(false);
    // 2. In-prompt pre-compaction summarization usage_update after /compact finishes
    expect(tracker.handleUsageUpdate({ used: 135893, size: 1000000 }, true, { promptDispatched: true })).toBe(false);
    // Even a hypothetical lower pre-compaction reading in standalone /compact must stay suppressed
    expect(tracker.handleUsageUpdate({ used: 120000, size: 1000000 }, true, { promptDispatched: true })).toBe(false);
    expect(sent).toEqual([]);

    // Compaction completed settles -> must stay reset and never emit stale usage
    expect(tracker.afterCompactionCompleted({ allowReemit: false })).toBe(false);
    expect(tracker.contextUsage).toBeNull();
    expect(tracker.sendIfChanged()).toBe(false);
    expect(sent).toEqual([]);
  });

  it('ignores pre-prompt and non-dropping model-switch usage_updates during /compact <follow-up>', () => {
    const sent: Array<{ used: number; size: number }> = [];
    const tracker = new AntigravityContextUsageTracker((usage) => sent.push(usage));

    // Subcase 1: pre-prompt model-switch usage_update before prompt_dispatched
    tracker.beginTurn({ allowPostCompactionInTurn: true });
    expect(tracker.handleUsageUpdate({ used: 131824, size: 1000000 }, true, { promptDispatched: false })).toBe(false);
    // Actual compaction summarization usage_update after prompt_dispatched -> still suppressed
    expect(tracker.handleUsageUpdate({ used: 135893, size: 1000000 }, true, { promptDispatched: true })).toBe(false);
    // Genuine post-compaction follow-up usage_update -> streams live
    expect(tracker.handleUsageUpdate({ used: 18000, size: 1000000 }, true, { promptDispatched: true })).toBe(true);
    expect(sent).toEqual([{ used: 18000, size: 1000000 }]);

    // Subcase 2: warm session (0ms MCP wait) where model-switch usage_update arrives after prompt_dispatched
    sent.length = 0;
    tracker.beginTurn({ allowPostCompactionInTurn: true });
    expect(tracker.handleUsageUpdate({ used: 131824, size: 1000000 }, true, { promptDispatched: true })).toBe(false);
    // Summarization usage_update is >= model-switch usage -> still suppressed
    expect(tracker.handleUsageUpdate({ used: 135893, size: 1000000 }, true, { promptDispatched: true })).toBe(false);
    // Post-compaction follow-up step drops below summarization total -> streams live
    expect(tracker.handleUsageUpdate({ used: 22000, size: 1000000 }, true, { promptDispatched: true })).toBe(true);
    expect(sent).toEqual([{ used: 22000, size: 1000000 }]);
  });

  it('detects usage drops for mid-turn automatic compaction', () => {
    const tracker = new AntigravityContextUsageTracker(() => {});
    expect(tracker.isUsageDrop({ used: 50000, size: 1000000 })).toBe(false);
    tracker.handleUsageUpdate({ used: 800000, size: 1000000 }, false);
    expect(tracker.isUsageDrop({ used: 850000, size: 1000000 })).toBe(false);
    expect(tracker.isUsageDrop({ used: 90000, size: 1000000 })).toBe(true);
    expect(tracker.isUsageDrop({ used: 0, size: 1000000 })).toBe(false);
  });
});

describe('AntigravityCompactionCoordinator', () => {
  it('emits summary and settles compacting mid-turn for /compact <follow-up> without duplicating at turn end', async () => {
    const events: string[] = [];
    let steps: AntigravityTranscriptStep[] = [
      { step_index: 5, type: 'CHECKPOINT', content: 'Compacted summary body' },
    ];
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => steps,
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => events.push('auto-started'),
      onCompactSummary: (s) => events.push(`summary:${s}`),
      flushSession: async () => { events.push('flush'); },
      onCompactionCompleted: () => events.push('completed'),
      onMidTurnCompactionSettled: ({ hasPlannerResponseAfterLastCheckpoint }) =>
        events.push(`settled:${hasPlannerResponseAfterLastCheckpoint}`),
      retryDelayMs: 5,
    });

    coordinator.resetSession(3);
    coordinator.beginTurn(true);

    // Mid-turn check triggered right after compaction's usage_update #1
    await coordinator.scheduleMidTurnCheck('sess-1', { retryIfEmpty: true });
    expect(events).toEqual([
      'summary:Compacted summary body',
      'flush',
      'completed',
      'settled:false',
    ]);

    // Follow-up planner steps execute and turn finishes -> must not duplicate summary or completed
    steps = [
      { step_index: 5, type: 'CHECKPOINT', content: 'Compacted summary body' },
      { step_index: 6, type: 'PLANNER_RESPONSE', content: 'follow-up done' },
    ];
    const outcome = await coordinator.finishTurn({
      sessionId: 'sess-1',
      steps,
      abortRequested: false,
    });
    expect(outcome).toEqual({ shouldResetContextUsage: false, compactionFailed: false });
    expect(events).toEqual([
      'summary:Compacted summary body',
      'flush',
      'completed',
      'settled:false',
    ]);
  });

  it('retries once when transcript.jsonl flushes slightly after usage_update #1', async () => {
    const events: string[] = [];
    let readCount = 0;
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => {
        readCount += 1;
        return readCount >= 2 ? [{ step_index: 8, type: 'CHECKPOINT', content: 'Delayed checkpoint' }] : [];
      },
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => events.push('auto-started'),
      onCompactSummary: (s) => events.push(`summary:${s}`),
      flushSession: async () => { events.push('flush'); },
      onCompactionCompleted: () => events.push('completed'),
      onMidTurnCompactionSettled: () => events.push('settled'),
      retryDelayMs: 10,
    });

    coordinator.resetSession(4);
    coordinator.beginTurn(true);
    await coordinator.scheduleMidTurnCheck('sess-1', { retryIfEmpty: true });
    expect(events).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(events).toEqual([
      'summary:Delayed checkpoint',
      'flush',
      'completed',
      'settled',
    ]);

    const outcome = await coordinator.finishTurn({
      sessionId: 'sess-1',
      steps: [{ step_index: 8, type: 'CHECKPOINT', content: 'Delayed checkpoint' }],
      abortRequested: false,
    });
    expect(outcome).toEqual({ shouldResetContextUsage: false, compactionFailed: false });
  });

  it('emits Compaction started + summary mid-turn on automatic compaction in a normal turn', async () => {
    const events: string[] = [];
    const steps: AntigravityTranscriptStep[] = [
      { step_index: 12, type: 'CHECKPOINT', content: 'Auto summary' },
    ];
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => steps,
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => events.push('auto-started'),
      onCompactSummary: (s) => events.push(`summary:${s}`),
      flushSession: async () => { events.push('flush'); },
      onCompactionCompleted: () => events.push('completed'),
      onMidTurnCompactionSettled: () => events.push('settled'),
    });

    coordinator.resetSession(10);
    coordinator.beginTurn(false);
    await coordinator.scheduleMidTurnCheck('sess-1');
    expect(events).toEqual([
      'auto-started',
      'summary:Auto summary',
      'flush',
      'completed',
      'settled',
    ]);
  });

  it('handles standalone /compact caught only at turn end and reports failure when no checkpoint exists', async () => {
    const events: string[] = [];
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => [],
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => events.push('auto-started'),
      onCompactSummary: (s) => events.push(`summary:${s}`),
      flushSession: async () => { events.push('flush'); },
      onCompactionCompleted: () => events.push('completed'),
      onMidTurnCompactionSettled: () => events.push('settled'),
    });

    // Standalone /compact where checkpoint only appears at turn end
    coordinator.resetSession(2);
    coordinator.beginTurn(true);
    const okOutcome = await coordinator.finishTurn({
      sessionId: 'sess-1',
      steps: [{ step_index: 3, type: 'CHECKPOINT', content: 'Standalone summary' }],
      abortRequested: false,
    });
    expect(okOutcome).toEqual({ shouldResetContextUsage: true, compactionFailed: false });
    expect(events).toEqual(['summary:Standalone summary']);

    // Standalone /compact that fails without writing a checkpoint
    coordinator.beginTurn(true);
    const failOutcome = await coordinator.finishTurn({
      sessionId: 'sess-1',
      steps: [{ step_index: 3, type: 'CHECKPOINT', content: 'Standalone summary' }],
      abortRequested: false,
    });
    expect(failOutcome).toEqual({ shouldResetContextUsage: false, compactionFailed: true });
  });

  it('preserves active /compact turn state when backend starts or restarts mid-turn', async () => {
    const events: string[] = [];
    let steps: AntigravityTranscriptStep[] = [
      { step_index: 10, type: 'CHECKPOINT', content: 'Prior checkpoint' },
    ];
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => steps,
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => events.push('auto-started'),
      onCompactSummary: (s) => events.push(`summary:${s}`),
      flushSession: async () => { events.push('flush'); },
      onCompactionCompleted: () => events.push('completed'),
      onMidTurnCompactionSettled: () => events.push('settled'),
      retryDelayMs: 5,
    });

    // Simulate `/compact <follow-up>` starting before `startBackend()` restarts/cold-starts agy
    coordinator.beginTurn(true);
    coordinator.syncSessionBaseline(10);

    // New checkpoint lands mid-turn; must emit immediately without a duplicate auto-started event
    steps = [
      { step_index: 10, type: 'CHECKPOINT', content: 'Prior checkpoint' },
      { step_index: 11, type: 'CHECKPOINT', content: 'Fresh compacted summary' },
    ];
    await coordinator.scheduleMidTurnCheck('sess-1', { retryIfEmpty: true });
    expect(events).toEqual([
      'summary:Fresh compacted summary',
      'flush',
      'completed',
      'settled',
    ]);

    // Turn finishes after follow-up response -> must not duplicate summary or auto-started
    steps = [
      ...steps,
      { step_index: 12, type: 'PLANNER_RESPONSE', content: 'Follow-up answer' },
    ];
    const outcome = await coordinator.finishTurn({
      sessionId: 'sess-1',
      steps,
      abortRequested: false,
    });
    expect(outcome).toEqual({ shouldResetContextUsage: false, compactionFailed: false });
    expect(events).toEqual([
      'summary:Fresh compacted summary',
      'flush',
      'completed',
      'settled',
    ]);
  });

  it('reports hasPlannerResponseAfterLastCheckpoint=true when follow-up response already landed before mid-turn scan', async () => {
    const settledDetails: Array<{
      isCompactCommand: boolean;
      hasPlannerResponseAfterLastCheckpoint: boolean;
    }> = [];
    const coordinator = new AntigravityCompactionCoordinator({
      readTranscript: async () => [
        { step_index: 20, type: 'CHECKPOINT', content: 'Compacted summary' },
        { step_index: 21, type: 'PLANNER_RESPONSE', content: 'Follow-up output' },
      ],
      readSummary: async (_sid, _idx, fallback) => fallback ?? null,
      onAutoCompactionStarted: () => {},
      onCompactSummary: () => {},
      flushSession: async () => {},
      onCompactionCompleted: () => {},
      onMidTurnCompactionSettled: (details) => settledDetails.push(details),
    });

    coordinator.resetSession(19);
    coordinator.beginTurn(true);
    await coordinator.scheduleMidTurnCheck('sess-1');
    expect(settledDetails).toEqual([
      { isCompactCommand: true, hasPlannerResponseAfterLastCheckpoint: true },
    ]);
  });
});
