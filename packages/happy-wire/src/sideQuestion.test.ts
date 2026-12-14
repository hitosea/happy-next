import { describe, expect, it } from 'vitest';
import {
  SIDE_QUESTION_ASK_RPC,
  SIDE_QUESTION_CANCEL_RPC,
  SIDE_QUESTION_CLOSE_RPC,
  SIDE_QUESTION_POLL_RPC,
  SessionCapabilitiesSchema,
  SideQuestionAskRequestSchema,
  SideQuestionAskResponseSchema,
  SideQuestionCancelRequestSchema,
  SideQuestionCancelResponseSchema,
  SideQuestionCloseRequestSchema,
  SideQuestionCloseResponseSchema,
  SideQuestionPollRequestSchema,
  SideQuestionProgressEventSchema,
} from './sideQuestion';

describe('sideQuestion wire schemas', () => {
  it('exposes stable RPC method names', () => {
    expect(SIDE_QUESTION_ASK_RPC).toBe('sideQuestionAsk');
    expect(SIDE_QUESTION_POLL_RPC).toBe('sideQuestionPoll');
    expect(SIDE_QUESTION_CANCEL_RPC).toBe('sideQuestionCancel');
    expect(SIDE_QUESTION_CLOSE_RPC).toBe('sideQuestionClose');
  });

  it('parses SessionCapabilities with native side question capability declarations', () => {
    const claudeCaps = SessionCapabilitiesSchema.parse({
      canSteer: true,
      supportsSideQuestion: true,
      sideQuestionMode: 'cache-safe',
    });
    expect(claudeCaps.supportsSideQuestion).toBe(true);
    expect(claudeCaps.sideQuestionMode).toBe('cache-safe');

    const codexCaps = SessionCapabilitiesSchema.parse({
      supportsSideQuestion: true,
      sideQuestionMode: 'ephemeral-fork',
    });
    expect(codexCaps.sideQuestionMode).toBe('ephemeral-fork');

    const unsupportedCaps = SessionCapabilitiesSchema.parse({
      supportsSideQuestion: false,
    });
    expect(unsupportedCaps.supportsSideQuestion).toBe(false);
    expect(unsupportedCaps.sideQuestionMode).toBeUndefined();
  });

  it('validates sideQuestionAsk request and rejects blank questions', () => {
    const valid = SideQuestionAskRequestSchema.parse({
      requestId: 'req-1',
      question: '  What does this helper do?  ',
      history: [{ question: 'First?', response: 'First answer.' }],
      waitMs: 5000,
    });
    expect(valid.question).toBe('What does this helper do?');
    expect(valid.history).toHaveLength(1);

    expect(SideQuestionAskRequestSchema.safeParse({ question: '   ' }).success).toBe(false);
    expect(SideQuestionAskRequestSchema.safeParse({ question: 'ok', waitMs: 60000 }).success).toBe(false);
  });

  it('validates progress events and ask/poll responses across all terminal and running states', () => {
    const started = SideQuestionProgressEventSchema.parse({
      type: 'started',
      seq: 1,
      timestamp: 1000,
    });
    const retry = SideQuestionProgressEventSchema.parse({
      type: 'api_retry',
      seq: 2,
      timestamp: 2000,
      attempt: 2,
      maxRetries: 5,
      retryDelayMs: 1500,
      error: 'overloaded',
    });
    const delta = SideQuestionProgressEventSchema.parse({
      type: 'delta',
      seq: 3,
      timestamp: 2500,
      delta: 'Hello ',
    });

    const running = SideQuestionAskResponseSchema.parse({
      status: 'running',
      requestId: 'req-1',
      seq: 3,
      partialResponse: 'Hello ',
      progress: [started, retry, delta],
    });
    expect(running.status).toBe('running');

    const completed = SideQuestionAskResponseSchema.parse({
      status: 'completed',
      requestId: 'req-1',
      seq: 4,
      response: 'Hello world',
      synthetic: false,
    });
    expect(completed.status).toBe('completed');

    const cancelled = SideQuestionAskResponseSchema.parse({
      status: 'cancelled',
      requestId: 'req-1',
      code: 'side_question_cancelled',
    });
    expect(cancelled.status).toBe('cancelled');

    const busy = SideQuestionAskResponseSchema.parse({
      status: 'error',
      code: 'side_question_busy',
      error: 'Side question already running',
    });
    expect(busy.status).toBe('error');

    const unsupported = SideQuestionAskResponseSchema.parse({
      status: 'error',
      code: 'unsupported',
      error: 'Not supported',
    });
    expect(unsupported.status).toBe('error');
  });

  it('validates poll, cancel, and close schemas', () => {
    expect(SideQuestionPollRequestSchema.parse({ requestId: 'req-1', afterSeq: 2, waitMs: 10000 })).toMatchObject({
      requestId: 'req-1',
      afterSeq: 2,
    });
    expect(SideQuestionCancelRequestSchema.parse({})).toEqual({});
    expect(SideQuestionCancelResponseSchema.parse({ ok: true, cancelled: true, requestId: 'req-1' })).toMatchObject({
      ok: true,
      cancelled: true,
    });
    expect(SideQuestionCloseRequestSchema.parse(undefined)).toBeUndefined();
    expect(SideQuestionCloseRequestSchema.parse({ reason: 'sheet_closed' })).toEqual({ reason: 'sheet_closed' });
    expect(SideQuestionCloseResponseSchema.parse({ ok: true, closed: true })).toEqual({ ok: true, closed: true });
  });
});
