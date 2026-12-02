import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AntigravityTranscriptStep } from './transcript';
import { AntigravitySteering } from './steering';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('AntigravitySteering', () => {
  let reported: Array<{ pendingId: string; outcome: 'read' | 'dropped' }>;
  let cancelled: boolean;
  let transcriptSteps: AntigravityTranscriptStep[];
  let steering: AntigravitySteering;

  beforeEach(() => {
    vi.useFakeTimers();
    reported = [];
    cancelled = false;
    transcriptSteps = [{ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nfirst\n</USER_REQUEST>' }];
    steering = new AntigravitySteering({
      sessionId: () => 'agy-session-1',
      report: (pendingId, outcome) => reported.push({ pendingId, outcome }),
      cancelled: () => cancelled,
      readTranscript: async () => transcriptSteps,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports read immediately when agy resolves the primary prompt to hand off to the steer, and settles only after the steer finishes', async () => {
    const main = deferred();
    const steer1 = deferred();
    steering.beginTurn(main.promise);

    await steering.add('p1', 'also say apple', () => steer1.promise);
    expect(reported).toEqual([]);

    // agy acp immediately resolves the primary prompt when it accepts the steer
    main.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'read' }]);

    let settled = false;
    const settling = steering.settle().then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);

    steer1.resolve();
    await settling;
    expect(settled).toBe(true);
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'read' }]);
  });

  it('chains multiple consecutive steers and waits for the final one to settle', async () => {
    const main = deferred();
    const steer1 = deferred();
    const steer2 = deferred();
    steering.beginTurn(main.promise);

    await steering.add('p1', 'steer 1', () => steer1.promise);
    main.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'read' }]);

    const settling = steering.settle();

    // Second steer arrives while steer1 is still running
    await steering.add('p2', 'steer 2', () => steer2.promise);
    steer1.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(reported).toEqual([
      { pendingId: 'p1', outcome: 'read' },
      { pendingId: 'p2', outcome: 'read' },
    ]);

    let done = false;
    void settling.then(() => { done = true; });
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(false);

    steer2.resolve();
    await settling;
    expect(done).toBe(true);
  });

  it('detects a steer via transcript when the main prompt had already settled before it arrived', async () => {
    const main = deferred();
    steering.beginTurn(main.promise);
    main.resolve();
    await Promise.resolve();

    const steer1 = deferred();
    await steering.add('p1', 'follow up', () => steer1.promise);
    expect(reported).toEqual([]);

    transcriptSteps = [
      ...transcriptSteps,
      { step_index: 1, type: 'USER_INPUT', content: '<USER_REQUEST>\nfollow up\n</USER_REQUEST>' },
    ];
    await vi.advanceTimersByTimeAsync(250);
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'read' }]);

    steer1.resolve();
    await steering.settle();
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'read' }]);
  });

  it('reports dropped when the steered prompt rejects', async () => {
    const main = deferred();
    const steer1 = deferred();
    steering.beginTurn(main.promise);

    await steering.add('p1', 'will fail', () => steer1.promise);
    steer1.reject(new Error('rpc failed'));
    await steering.settle();
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
  });

  it('reports dropped when the turn is cancelled before the steer is confirmed read', async () => {
    const main = deferred();
    const steer1 = deferred();
    steering.beginTurn(main.promise);

    await steering.add('p1', 'cancelled steer', () => steer1.promise);
    cancelled = true;
    main.resolve();
    steer1.resolve();
    await steering.settle();
    expect(reported).toEqual([{ pendingId: 'p1', outcome: 'dropped' }]);
  });
});
