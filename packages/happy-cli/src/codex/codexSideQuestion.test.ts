import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/agent/core';
import { CodexAppServerBackend } from './appserver/CodexAppServerBackend';
import { Methods } from './appserver/types';
import {
  CODEX_SIDE_CONVERSATION_PROMPT,
  createCodexSideQuestionProvider,
} from './codexSideQuestion';
import { SideQuestionRpcController } from '@/modules/common/sideQuestion';

interface MockPeer {
  isAlive: boolean;
  spawn: ReturnType<typeof vi.fn>;
  request: ReturnType<typeof vi.fn>;
  notify: ReturnType<typeof vi.fn>;
  respond: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  onNotification: ReturnType<typeof vi.fn>;
  onServerRequest: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
  emitNotification: (method: string, params: unknown) => void;
  emitServerRequest: (method: string, params: unknown, id: number | string) => void;
}

function createHarness() {
  let notificationHandler: ((method: string, params: unknown) => void) | null = null;
  let serverRequestHandler: ((method: string, params: unknown, id: number | string) => void) | null = null;
  const closeHandlers: Array<() => void> = [];

  const mockPeer: MockPeer = {
    isAlive: true,
    spawn: vi.fn().mockResolvedValue(undefined),
    request: vi.fn(),
    notify: vi.fn(),
    respond: vi.fn(),
    close: vi.fn().mockImplementation(async () => {
      mockPeer.isAlive = false;
      for (const cb of closeHandlers) cb();
    }),
    onNotification: vi.fn((cb) => {
      notificationHandler = cb;
    }),
    onServerRequest: vi.fn((cb) => {
      serverRequestHandler = cb;
    }),
    onClose: vi.fn((cb) => {
      closeHandlers.push(cb);
    }),
    emitNotification(method: string, params: unknown) {
      notificationHandler?.(method, params);
    },
    emitServerRequest(method: string, params: unknown, id: number | string) {
      serverRequestHandler?.(method, params, id);
    },
  };

  const permissionHandler = {
    handleToolCall: vi.fn().mockResolvedValue({ decision: 'approved' }),
  };

  const backend = new CodexAppServerBackend({
    cwd: '/tmp/project',
    command: 'codex',
    permissionHandler,
  });

  // Inject mock JSON-RPC peer
  (backend as any).peer = mockPeer;

  const mainMessages: AgentMessage[] = [];
  backend.onMessage((msg) => mainMessages.push(msg));

  const startMainThread = async (threadId = 'thread-main-1') => {
    mockPeer.request.mockImplementation(async (method: string) => {
      if (method === Methods.INITIALIZE) {
        return { userAgent: 'codex-app-server/0.177.4' };
      }
      if (method === Methods.THREAD_START) {
        return {
          thread: { id: threadId, ephemeral: false, turns: [], cwd: '/tmp/project' },
          model: 'gpt-5.4',
          modelProvider: 'openai',
          cwd: '/tmp/project',
          approvalPolicy: 'on-request',
          sandbox: 'workspace-write',
        };
      }
      return {};
    });

    await backend.startSession();
    mainMessages.length = 0;
    mockPeer.request.mockReset();
  };

  return { backend, mockPeer, mainMessages, permissionHandler, startMainThread };
}

describe('Codex native ephemeral /side (/btw) lifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('forks ephemeral thread with excludeTurns, injects <side_conversation>, reuses across follow-ups, isolates notifications, and unsubscribes on close', async () => {
    const { backend, mockPeer, mainMessages, permissionHandler, startMainThread } = createHarness();
    await startMainThread('thread-main-1');

    let turnCounter = 0;
    mockPeer.request.mockImplementation(async (method: string, params: any) => {
      if (method === Methods.THREAD_FORK) {
        return {
          thread: { id: 'thread-side-ephemeral-1', ephemeral: true, turns: [], cwd: '/tmp/project', path: null },
          model: 'gpt-5.4',
          modelProvider: 'openai',
          cwd: '/tmp/project',
          approvalPolicy: 'never',
          sandbox: 'read-only',
        };
      }
      if (method === Methods.THREAD_INJECT_ITEMS) {
        return {};
      }
      if (method === Methods.TURN_START) {
        turnCounter += 1;
        return { turn: { id: `side-turn-${turnCounter}`, status: 'inProgress', items: [] } };
      }
      if (method === Methods.THREAD_UNSUBSCRIBE) {
        return { status: 'unsubscribed' };
      }
      throw new Error(`Unexpected RPC: ${method} ${JSON.stringify(params)}`);
    });

    const controller = new SideQuestionRpcController(
      createCodexSideQuestionProvider({ getBackend: () => backend }),
    );

    // First question triggers ephemeral fork + inject_items + turn/start
    const ask1Promise = controller.handleAsk({
      requestId: 'sq-codex-1',
      question: 'Explain the auth flow',
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(mockPeer.request).toHaveBeenCalledWith(Methods.TURN_START, expect.anything()));

    expect(mockPeer.request).toHaveBeenNthCalledWith(1, Methods.THREAD_FORK, {
      threadId: 'thread-main-1',
      ephemeral: true,
      excludeTurns: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    expect(mockPeer.request).toHaveBeenNthCalledWith(2, Methods.THREAD_INJECT_ITEMS, {
      threadId: 'thread-side-ephemeral-1',
      items: [
        {
          type: 'message',
          role: 'developer',
          content: [{ type: 'input_text', text: CODEX_SIDE_CONVERSATION_PROMPT }],
        },
      ],
    });
    expect(mockPeer.request).toHaveBeenNthCalledWith(3, Methods.TURN_START, {
      threadId: 'thread-side-ephemeral-1',
      input: [{ type: 'text', text: 'Explain the auth flow' }],
    });

    // Side thread approval request must be auto-declined without touching main permissionHandler
    mockPeer.emitServerRequest(
      Methods.COMMAND_EXECUTION_APPROVAL,
      { threadId: 'thread-side-ephemeral-1', turnId: 'side-turn-1', itemId: 'item-1', command: 'rm -rf .' },
      42,
    );
    expect(permissionHandler.handleToolCall).not.toHaveBeenCalled();
    expect(mockPeer.respond).toHaveBeenCalledWith(42, { decision: 'decline' });

    // Stream side-thread notifications; main thread must receive zero messages
    mockPeer.emitNotification(Methods.NOTIFY_TURN_STARTED, {
      threadId: 'thread-side-ephemeral-1',
      turn: { id: 'side-turn-1' },
    });
    mockPeer.emitNotification(Methods.NOTIFY_AGENT_MESSAGE_DELTA, {
      threadId: 'thread-side-ephemeral-1',
      delta: 'Auth uses ',
    });
    mockPeer.emitNotification(Methods.NOTIFY_AGENT_MESSAGE_DELTA, {
      threadId: 'thread-side-ephemeral-1',
      delta: 'JWT tokens.',
    });
    mockPeer.emitNotification(Methods.NOTIFY_TURN_COMPLETED, {
      threadId: 'thread-side-ephemeral-1',
      turn: { id: 'side-turn-1', status: 'completed', items: [] },
    });

    let res1 = await ask1Promise;
    if (res1.status === 'running') {
      res1 = await controller.handlePoll({ requestId: 'sq-codex-1', afterSeq: res1.seq, waitMs: 5000 });
    }
    expect(res1).toMatchObject({
      status: 'completed',
      requestId: 'sq-codex-1',
      response: 'Auth uses JWT tokens.',
    });
    expect(mainMessages).toHaveLength(0);

    // Follow-up question reuses the SAME ephemeral side thread (no second fork or inject_items)
    const ask2Promise = controller.handleAsk({
      requestId: 'sq-codex-2',
      question: 'Where are tokens verified?',
      waitMs: 5000,
    });
    await vi.waitFor(() => expect(mockPeer.request).toHaveBeenCalledTimes(4));
    expect(mockPeer.request).toHaveBeenNthCalledWith(4, Methods.TURN_START, {
      threadId: 'thread-side-ephemeral-1',
      input: [{ type: 'text', text: 'Where are tokens verified?' }],
    });

    mockPeer.emitNotification(Methods.NOTIFY_ITEM_COMPLETED, {
      threadId: 'thread-side-ephemeral-1',
      item: { id: 'item-2', type: 'agentMessage', text: 'In authMiddleware.ts.' },
    });
    mockPeer.emitNotification(Methods.NOTIFY_TURN_COMPLETED, {
      threadId: 'thread-side-ephemeral-1',
      turn: { id: 'side-turn-2', status: 'completed', items: [] },
    });

    const res2 = await ask2Promise;
    expect(res2).toMatchObject({
      status: 'completed',
      response: 'In authMiddleware.ts.',
    });

    // Closing side question unsubscribes the ephemeral thread
    const closeResp = await controller.handleClose({ reason: 'sheet_closed' });
    expect(closeResp).toEqual({ ok: true, closed: true });
    expect(mockPeer.request).toHaveBeenNthCalledWith(
      5,
      Methods.THREAD_UNSUBSCRIBE,
      { threadId: 'thread-side-ephemeral-1' },
      3000,
    );
    expect(backend.getSideThreadId()).toBeNull();
    expect(mainMessages).toHaveLength(0);
  });

  it('interrupts active side turn on cancel and unsubscribes on backend.dispose()', async () => {
    const { backend, mockPeer, startMainThread } = createHarness();
    await startMainThread('thread-main-2');

    mockPeer.request.mockImplementation(async (method: string) => {
      if (method === Methods.THREAD_FORK) {
        return {
          thread: { id: 'thread-side-ephemeral-2', ephemeral: true, turns: [], cwd: '/tmp/project' },
          model: 'gpt-5.4',
          modelProvider: 'openai',
          cwd: '/tmp/project',
          approvalPolicy: 'never',
          sandbox: 'read-only',
        };
      }
      if (method === Methods.THREAD_INJECT_ITEMS) return {};
      if (method === Methods.TURN_START) return { turn: { id: 'side-turn-cancel', status: 'inProgress', items: [] } };
      if (method === Methods.TURN_INTERRUPT) return {};
      if (method === Methods.THREAD_UNSUBSCRIBE) return { status: 'unsubscribed' };
      return {};
    });

    const controller = new SideQuestionRpcController(
      createCodexSideQuestionProvider({ getBackend: () => backend }),
    );

    const askPromise = controller.handleAsk({
      requestId: 'sq-codex-cancel',
      question: 'Run a slow explanation',
      waitMs: 5000,
    });

    await vi.waitFor(() => expect(mockPeer.request).toHaveBeenCalledWith(Methods.TURN_START, expect.anything()));

    const cancelResp = await controller.handleCancel({ requestId: 'sq-codex-cancel' });
    expect(cancelResp).toMatchObject({ ok: true, cancelled: true, requestId: 'sq-codex-cancel' });

    await vi.waitFor(() =>
      expect(mockPeer.request).toHaveBeenCalledWith(
        Methods.TURN_INTERRUPT,
        { threadId: 'thread-side-ephemeral-2', turnId: 'side-turn-cancel' },
        3000,
      ),
    );

    const askResult = await askPromise;
    expect(askResult).toMatchObject({
      status: 'cancelled',
      code: 'side_question_cancelled',
    });

    // Disposing the main backend must automatically unsubscribe the lingering ephemeral side thread
    await backend.dispose();
    expect(mockPeer.request).toHaveBeenCalledWith(
      Methods.THREAD_UNSUBSCRIBE,
      { threadId: 'thread-side-ephemeral-2' },
      3000,
    );
    expect(backend.getSideThreadId()).toBeNull();
  });

  it('unsubscribes forked ephemeral thread immediately if thread/inject_items fails', async () => {
    const { backend, mockPeer, startMainThread } = createHarness();
    await startMainThread('thread-main-3');

    mockPeer.request.mockImplementation(async (method: string) => {
      if (method === Methods.THREAD_FORK) {
        return {
          thread: { id: 'thread-side-leaked', ephemeral: true, turns: [], cwd: '/tmp/project' },
          model: 'gpt-5.4',
          modelProvider: 'openai',
          cwd: '/tmp/project',
          approvalPolicy: 'never',
          sandbox: 'read-only',
        };
      }
      if (method === Methods.THREAD_INJECT_ITEMS) {
        throw new Error('inject failed');
      }
      if (method === Methods.THREAD_UNSUBSCRIBE) {
        return { status: 'unsubscribed' };
      }
      return {};
    });

    const controller = new SideQuestionRpcController(
      createCodexSideQuestionProvider({ getBackend: () => backend }),
    );

    const res = await controller.handleAsk({
      question: 'Will this leak?',
      waitMs: 2000,
    });
    expect(res).toMatchObject({
      status: 'error',
      code: 'failed',
      error: 'inject failed',
    });
    expect(mockPeer.request).toHaveBeenCalledWith(
      Methods.THREAD_UNSUBSCRIBE,
      { threadId: 'thread-side-leaked' },
      3000,
    );
    expect(backend.getSideThreadId()).toBeNull();
  });
});
