import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { Query } from './sdk/query';
import {
  CLAUDE_SIDE_QUESTION_CAPABILITY,
  createClaudeSideQuestionProvider,
  hasClaudeSideQuestionCapability,
} from './claudeSideQuestion';
import { SideQuestionRpcController } from '@/modules/common/sideQuestion';

function createMockClaudeQuery() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const writtenFrames: any[] = [];
  stdin.on('data', (chunk) => {
    for (const line of chunk.toString('utf8').split('\n')) {
      if (line.trim()) {
        writtenFrames.push(JSON.parse(line));
      }
    }
  });

  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const q = new Query(stdin, stdout, exitPromise);

  const emitStdout = (frame: Record<string, unknown>) => {
    stdout.write(JSON.stringify(frame) + '\n');
  };

  const close = () => {
    stdout.end();
    resolveExit();
  };

  return { query: q, writtenFrames, emitStdout, close };
}

describe('Claude native side_question integration', () => {
  it('detects side_question_message_v1 from initialize capabilities and degrades when absent', async () => {
    const supportedMock = createMockClaudeQuery();
    const initPromise = supportedMock.query.initialize(2000);
    await vi.waitFor(() => expect(supportedMock.writtenFrames).toHaveLength(1));
    expect(supportedMock.writtenFrames[0]).toMatchObject({
      type: 'control_request',
      request: { subtype: 'initialize' },
    });

    supportedMock.emitStdout({
      type: 'control_response',
      response: {
        request_id: supportedMock.writtenFrames[0].request_id,
        subtype: 'success',
        response: {
          commands: [{ name: 'compact', description: 'Compact history' }],
          capabilities: [CLAUDE_SIDE_QUESTION_CAPABILITY],
        },
      },
    });

    const init = await initPromise;
    expect(hasClaudeSideQuestionCapability(init)).toBe(true);
    expect(await supportedMock.query.supportsSideQuestion()).toBe(true);
    supportedMock.close();

    const legacyMock = createMockClaudeQuery();
    const legacyPromise = legacyMock.query.supportsSideQuestion(2000);
    await vi.waitFor(() => expect(legacyMock.writtenFrames).toHaveLength(1));
    legacyMock.emitStdout({
      type: 'control_response',
      response: {
        request_id: legacyMock.writtenFrames[0].request_id,
        subtype: 'success',
        response: {
          commands: [],
          capabilities: ['ui_surface_v1'],
        },
      },
    });
    expect(await legacyPromise).toBe(false);
    legacyMock.close();
  });

  it('handles multi-turn history, progress events (started/api_retry), and keeps main stream isolated', async () => {
    const mock = createMockClaudeQuery();
    const leakedMainMessages: unknown[] = [];
    const mainLoop = (async () => {
      for await (const msg of mock.query) {
        leakedMainMessages.push(msg);
      }
    })();

    const controller = new SideQuestionRpcController(
      createClaudeSideQuestionProvider({
        getQuery: () => mock.query,
        isSupported: () => true,
      }),
    );

    const askPromise = controller.handleAsk({
      requestId: 'sq-1',
      question: 'Why did the build fail?',
      history: [{ question: 'Earlier?', response: 'Earlier answer.' }],
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(mock.writtenFrames).toHaveLength(1));
    const frame = mock.writtenFrames[0];
    expect(frame).toMatchObject({
      type: 'control_request',
      request: {
        subtype: 'side_question',
        question: 'Why did the build fail?',
        history: [{ question: 'Earlier?', response: 'Earlier answer.' }],
      },
    });

    // Emit started + api_retry progress; api_retry wakes sideQuestionAsk with running status
    mock.emitStdout({
      type: 'system',
      subtype: 'control_request_progress',
      request_id: frame.request_id,
      status: 'started',
    });
    mock.emitStdout({
      type: 'system',
      subtype: 'control_request_progress',
      request_id: frame.request_id,
      status: 'api_retry',
      attempt: 2,
      max_retries: 5,
      retry_delay_ms: 1000,
      error: 'overloaded',
    });

    const firstSnap = await askPromise;
    expect(firstSnap.status).toBe('running');
    if (firstSnap.status === 'running') {
      expect(firstSnap.progress?.map((p) => p.type)).toEqual(['started', 'api_retry']);
      expect(firstSnap.progress?.[1]).toMatchObject({ type: 'api_retry', attempt: 2 });
    }

    // Second concurrent request must be rejected as busy
    const busyResp = await controller.handleAsk({
      requestId: 'sq-2',
      question: 'Another question while busy',
      waitMs: 100,
    });
    expect(busyResp).toMatchObject({
      status: 'error',
      code: 'side_question_busy',
    });

    // Poll for completion
    const pollPromise = controller.handlePoll({
      requestId: 'sq-1',
      afterSeq: firstSnap.status === 'running' ? firstSnap.seq : 0,
      waitMs: 5000,
    });

    mock.emitStdout({
      type: 'control_response',
      response: {
        request_id: frame.request_id,
        subtype: 'success',
        response: {
          response: 'Because tsconfig missed a path alias.',
          synthetic: false,
        },
      },
    });

    const completed = await pollPromise;
    expect(completed).toMatchObject({
      status: 'completed',
      requestId: 'sq-1',
      response: 'Because tsconfig missed a path alias.',
      synthetic: false,
    });

    // Ensure progress notifications never leaked into the main SDKMessage stream
    mock.close();
    await mainLoop;
    expect(leakedMainMessages).toHaveLength(0);
  });

  it('sends control_cancel_request and returns side_question_cancelled on cancel', async () => {
    const mock = createMockClaudeQuery();
    const controller = new SideQuestionRpcController(
      createClaudeSideQuestionProvider({
        getQuery: () => mock.query,
        isSupported: () => true,
      }),
    );

    const askPromise = controller.handleAsk({
      requestId: 'sq-cancel',
      question: 'Long running question',
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(mock.writtenFrames).toHaveLength(1));
    const sdkRequestId = mock.writtenFrames[0].request_id;

    const cancelResp = await controller.handleCancel({ requestId: 'sq-cancel' });
    expect(cancelResp).toMatchObject({
      ok: true,
      cancelled: true,
      requestId: 'sq-cancel',
    });

    await vi.waitFor(() => expect(mock.writtenFrames).toHaveLength(2));
    expect(mock.writtenFrames[1]).toEqual({
      type: 'control_cancel_request',
      request_id: sdkRequestId,
    });

    const askResult = await askPromise;
    expect(askResult).toMatchObject({
      status: 'cancelled',
      requestId: 'sq-cancel',
      code: 'side_question_cancelled',
    });

    mock.close();
  });

  it('gracefully degrades capability when onSideQuestion callback is not registered', async () => {
    const mock = createMockClaudeQuery();
    let supported = true;
    const onUnsupportedDetected = vi.fn(() => {
      supported = false;
    });

    const controller = new SideQuestionRpcController(
      createClaudeSideQuestionProvider({
        getQuery: () => mock.query,
        isSupported: () => supported,
        onUnsupportedDetected,
      }),
    );

    const askPromise = controller.handleAsk({
      requestId: 'sq-unsupported',
      question: 'Are you supported?',
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(mock.writtenFrames).toHaveLength(1));
    mock.emitStdout({
      type: 'control_response',
      response: {
        request_id: mock.writtenFrames[0].request_id,
        subtype: 'error',
        error: 'side_question is not supported in this context (onSideQuestion callback not registered)',
      },
    });

    const result = await askPromise;
    expect(result).toMatchObject({
      status: 'error',
      code: 'unsupported',
    });
    expect(onUnsupportedDetected).toHaveBeenCalledTimes(1);
    expect(supported).toBe(false);

    // Subsequent requests immediately return unsupported without hitting Claude stdin
    const second = await controller.handleAsk({
      requestId: 'sq-after-downgrade',
      question: 'Retry?',
      waitMs: 100,
    });
    expect(second).toMatchObject({
      status: 'error',
      code: 'unsupported',
    });
    expect(mock.writtenFrames).toHaveLength(1);

    mock.close();
  });

  it('returns no_conversation when no live Claude subprocess is active', async () => {
    const controller = new SideQuestionRpcController(
      createClaudeSideQuestionProvider({
        getQuery: () => null,
        isSupported: () => true,
      }),
    );

    const result = await controller.handleAsk({
      question: 'Hello?',
      waitMs: 100,
    });
    expect(result).toMatchObject({
      status: 'error',
      code: 'no_conversation',
    });
  });
});
