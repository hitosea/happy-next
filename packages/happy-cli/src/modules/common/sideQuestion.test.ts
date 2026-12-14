import { describe, expect, it, vi } from 'vitest';
import {
  SideQuestionError,
  SideQuestionRpcController,
  type SideQuestionProvider,
} from './sideQuestion';

describe('SideQuestionRpcController serialization', () => {
  it('serializes handleAsk behind an in-flight handleCancel so immediate re-ask does not fail with side_question_busy', async () => {
    let finishFirstCancel!: () => void;
    let askCount = 0;

    const provider: SideQuestionProvider = {
      ask: vi.fn<SideQuestionProvider['ask']>(({ question, signal }) => {
        askCount += 1;
        if (askCount === 1) {
          return new Promise<{ response: string }>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              finishFirstCancel = () => reject(new SideQuestionError('side_question_cancelled', 'Cancelled 1'));
            }, { once: true });
          });
        }
        return Promise.resolve({ response: `Answer for ${question}` });
      }),
    };

    const controller = new SideQuestionRpcController(provider);

    const ask1 = controller.handleAsk({
      requestId: 'sq-1',
      question: 'First',
      waitMs: 5000,
    });
    expect(askCount).toBe(1);

    // Start cancel (awaits first provider.ask settling on abort) and immediately re-ask
    const cancelPromise = controller.handleCancel({ requestId: 'sq-1' });
    const ask2 = controller.handleAsk({
      requestId: 'sq-2',
      question: 'Second',
      waitMs: 5000,
    });

    // ask1 resolves immediately as cancelled, while ask2 waits for cancel teardown before invoking provider.ask
    await expect(ask1).resolves.toMatchObject({
      status: 'cancelled',
      requestId: 'sq-1',
      code: 'side_question_cancelled',
    });
    expect(askCount).toBe(1);

    // Finish the first provider's async cancellation teardown
    finishFirstCancel();
    await expect(cancelPromise).resolves.toMatchObject({
      ok: true,
      cancelled: true,
      requestId: 'sq-1',
    });

    await expect(ask2).resolves.toMatchObject({
      status: 'completed',
      requestId: 'sq-2',
      response: 'Answer for Second',
    });
    expect(askCount).toBe(2);
  });

  it('serializes handleAsk behind an in-flight dispose/close and preserves cancelled result for waking waiters', async () => {
    let finishProviderClose!: () => void;
    const events: string[] = [];

    const provider: SideQuestionProvider = {
      ask: vi.fn<SideQuestionProvider['ask']>(({ question, signal }) => {
        events.push(`ask:${question}`);
        if (question === 'First') {
          return new Promise<{ response: string }>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              events.push('abort:First');
              reject(new SideQuestionError('side_question_cancelled', 'Closed'));
            }, { once: true });
          });
        }
        return Promise.resolve({ response: `Done ${question}` });
      }),
      close: vi.fn(() => {
        events.push('close:start');
        return new Promise<void>((resolve) => {
          finishProviderClose = () => {
            events.push('close:end');
            resolve();
          };
        });
      }),
    };

    const controller = new SideQuestionRpcController(provider);

    const ask1 = controller.handleAsk({
      requestId: 'sq-close-1',
      question: 'First',
      waitMs: 5000,
    });

    const closePromise = controller.handleClose({ reason: 'sheet_closed' });
    const ask2 = controller.handleAsk({
      requestId: 'sq-close-2',
      question: 'Second',
      waitMs: 5000,
    });

    // Waking ask1 must receive cancelled (not not_found) even though dispose() clears completedRuns
    await expect(ask1).resolves.toMatchObject({
      status: 'cancelled',
      requestId: 'sq-close-1',
      code: 'side_question_cancelled',
    });

    // ask2 must not start before close finishes
    await vi.waitFor(() => expect(events).toContain('close:start'));
    expect(events).not.toContain('ask:Second');

    finishProviderClose();
    await expect(closePromise).resolves.toEqual({ ok: true, closed: true });
    await expect(ask2).resolves.toMatchObject({
      status: 'completed',
      requestId: 'sq-close-2',
      response: 'Done Second',
    });

    expect(events).toEqual(['ask:First', 'abort:First', 'close:start', 'close:end', 'ask:Second']);
  });
});
