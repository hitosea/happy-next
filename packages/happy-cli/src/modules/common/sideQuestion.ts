import { randomUUID } from 'node:crypto';
import {
  SIDE_QUESTION_ASK_RPC,
  SIDE_QUESTION_CANCEL_RPC,
  SIDE_QUESTION_CLOSE_RPC,
  SIDE_QUESTION_POLL_RPC,
  SideQuestionAskRequestSchema,
  SideQuestionCancelRequestSchema,
  SideQuestionCloseRequestSchema,
  SideQuestionPollRequestSchema,
  type SideQuestionAskResponse,
  type SideQuestionCancelResponse,
  type SideQuestionCloseResponse,
  type SideQuestionErrorCode,
  type SideQuestionHistoryItem,
  type SideQuestionProgressEvent,
} from 'happy-wire';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { logger } from '@/ui/logger';

const DEFAULT_ASK_WAIT_MS = 1_500;
const DEFAULT_POLL_WAIT_MS = 12_000;
const MAX_WAIT_MS = 25_000;
const DELTA_COALESCE_MS = 100;
const MAX_STORED_PROGRESS_EVENTS = 256;
const MAX_COMPLETED_RUNS = 16;

export class SideQuestionError extends Error {
  constructor(
    public readonly code: SideQuestionErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'SideQuestionError';
  }
}

export interface SideQuestionRunCallbacks {
  onStarted: () => void;
  onApiRetry: (info?: {
    attempt?: number;
    maxRetries?: number;
    retryDelayMs?: number;
    error?: string;
  }) => void;
  onDelta: (delta: string) => void;
}

export interface SideQuestionProvider {
  ask(params: {
    question: string;
    history?: SideQuestionHistoryItem[];
    signal: AbortSignal;
    callbacks: SideQuestionRunCallbacks;
  }): Promise<{ response: string; synthetic?: boolean }>;
  close?(): Promise<void>;
}

interface Waiter {
  resolve: () => void;
  wakeOnProgress: boolean;
}

interface ActiveRun {
  requestId: string;
  abortController: AbortController;
  seq: number;
  partialResponse: string;
  progress: SideQuestionProgressEvent[];
  waiters: Set<Waiter>;
  deltaNotifyTimer: ReturnType<typeof setTimeout> | null;
  settled: boolean;
  finalResult: SideQuestionAskResponse | null;
  providerDone: Promise<void>;
}

function clampWaitMs(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(0, Math.min(MAX_WAIT_MS, Math.floor(value)));
}

/**
 * Registers fallback side-question RPC handlers that explicitly report `unsupported`
 * for agents without native side-question capabilities (Antigravity, Qoder, DeepSeek, Gemini).
 */
export function registerUnsupportedSideQuestionHandlers(rpcHandlerManager: RpcHandlerManager): void {
  const unsupportedResponse: SideQuestionAskResponse = {
    status: 'error',
    code: 'unsupported',
    error: 'Native side questions are not supported by this agent.',
  };

  rpcHandlerManager.registerHandler(SIDE_QUESTION_ASK_RPC, async () => unsupportedResponse);
  rpcHandlerManager.registerHandler(SIDE_QUESTION_POLL_RPC, async () => unsupportedResponse);
  rpcHandlerManager.registerHandler(SIDE_QUESTION_CANCEL_RPC, async (): Promise<SideQuestionCancelResponse> => ({
    ok: false,
    cancelled: false,
    code: 'unsupported',
    error: 'Native side questions are not supported by this agent.',
  }));
  rpcHandlerManager.registerHandler(SIDE_QUESTION_CLOSE_RPC, async (): Promise<SideQuestionCloseResponse> => ({
    ok: true,
    closed: false,
  }));
}

/**
 * Session-scoped RPC coordinator for native `/btw` (`/side`) side questions.
 *
 * Isolates side questions completely from `SessionMessage` persistence and main-turn queues,
 * enforces single-flight concurrency (`side_question_busy`), supports long-running progress/streaming
 * updates via bounded long-polling (`sideQuestionAsk` + `sideQuestionPoll`), and coordinates
 * clean cancellation (`sideQuestionCancel`) and lifecycle teardown (`sideQuestionClose`).
 */
export class SideQuestionRpcController {
  private activeRun: ActiveRun | null = null;
  private completedRuns = new Map<string, SideQuestionAskResponse>();
  private pendingLifecycleOp: Promise<void> | null = null;

  constructor(private readonly provider: SideQuestionProvider) {}

  hasActiveRun(): boolean {
    return this.activeRun !== null;
  }

  private runLifecycleOp<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.pendingLifecycleOp;
    const run = prev ? prev.then(fn, fn) : (async () => await fn())();
    const tracked = run.then(
      () => undefined,
      () => undefined,
    );
    this.pendingLifecycleOp = tracked;
    void tracked.finally(() => {
      if (this.pendingLifecycleOp === tracked) {
        this.pendingLifecycleOp = null;
      }
    });
    return run;
  }

  attach(rpcHandlerManager: RpcHandlerManager): void {
    rpcHandlerManager.registerHandler(SIDE_QUESTION_ASK_RPC, (params) => this.handleAsk(params));
    rpcHandlerManager.registerHandler(SIDE_QUESTION_POLL_RPC, (params) => this.handlePoll(params));
    rpcHandlerManager.registerHandler(SIDE_QUESTION_CANCEL_RPC, (params) => this.handleCancel(params));
    rpcHandlerManager.registerHandler(SIDE_QUESTION_CLOSE_RPC, (params) => this.handleClose(params));
  }

  async handleAsk(rawParams: unknown): Promise<SideQuestionAskResponse> {
    const parsed = SideQuestionAskRequestSchema.safeParse(rawParams);
    if (!parsed.success) {
      return {
        status: 'error',
        code: 'invalid_request',
        error: 'Side question must be a non-empty plain-text string.',
      };
    }

    // Serialize against in-flight cancel/dispose so an immediate re-ask does not fail
    // with `side_question_busy` or get torn down by an older close.
    while (this.pendingLifecycleOp) {
      await this.pendingLifecycleOp;
    }

    if (this.activeRun) {
      return {
        status: 'error',
        requestId: parsed.data.requestId,
        code: 'side_question_busy',
        error: 'A side question is already in progress.',
      };
    }

    const requestId = parsed.data.requestId ?? randomUUID();
    const waitMs = clampWaitMs(parsed.data.waitMs, DEFAULT_ASK_WAIT_MS);
    const run: ActiveRun = {
      requestId,
      abortController: new AbortController(),
      seq: 0,
      partialResponse: '',
      progress: [],
      waiters: new Set(),
      deltaNotifyTimer: null,
      settled: false,
      finalResult: null,
      providerDone: Promise.resolve(),
    };

    this.activeRun = run;
    this.completedRuns.delete(requestId);

    const pushProgress = (event: SideQuestionProgressEvent, immediateWake: boolean) => {
      if (run.settled) return;
      run.progress.push(event);
      if (run.progress.length > MAX_STORED_PROGRESS_EVENTS) {
        run.progress.splice(0, run.progress.length - MAX_STORED_PROGRESS_EVENTS);
      }
      if (immediateWake) {
        this.notifyWaiters(run, event.type !== 'started');
      } else if (!run.deltaNotifyTimer) {
        run.deltaNotifyTimer = setTimeout(() => {
          run.deltaNotifyTimer = null;
          this.notifyWaiters(run, true);
        }, DELTA_COALESCE_MS);
        run.deltaNotifyTimer.unref?.();
      }
    };

    run.providerDone = this.provider.ask({
      question: parsed.data.question,
      history: parsed.data.history,
      signal: run.abortController.signal,
      callbacks: {
        onStarted: () => {
          pushProgress({ type: 'started', seq: ++run.seq, timestamp: Date.now() }, true);
        },
        onApiRetry: (info) => {
          pushProgress({
            type: 'api_retry',
            seq: ++run.seq,
            timestamp: Date.now(),
            ...(info?.attempt !== undefined ? { attempt: info.attempt } : {}),
            ...(info?.maxRetries !== undefined ? { maxRetries: info.maxRetries } : {}),
            ...(info?.retryDelayMs !== undefined ? { retryDelayMs: info.retryDelayMs } : {}),
            ...(info?.error ? { error: info.error } : {}),
          }, true);
        },
        onDelta: (delta) => {
          if (!delta || run.settled) return;
          run.partialResponse += delta;
          pushProgress({
            type: 'delta',
            seq: ++run.seq,
            timestamp: Date.now(),
            delta,
          }, false);
        },
      },
    }).then(
      (result) => {
        this.finishRun(run, {
          status: 'completed',
          requestId,
          seq: ++run.seq,
          response: result.response,
          ...(result.synthetic !== undefined ? { synthetic: result.synthetic } : {}),
          ...(run.progress.length > 0 ? { progress: [...run.progress] } : {}),
        });
      },
      (error) => {
        if (
          run.abortController.signal.aborted
          || (error instanceof SideQuestionError && error.code === 'side_question_cancelled')
        ) {
          this.finishRun(run, {
            status: 'cancelled',
            requestId,
            code: 'side_question_cancelled',
            error: error instanceof Error ? error.message : 'Side question cancelled',
          });
          return;
        }
        if (error instanceof SideQuestionError) {
          this.finishRun(run, {
            status: 'error',
            requestId,
            code: error.code,
            error: error.message,
          });
          return;
        }
        this.finishRun(run, {
          status: 'error',
          requestId,
          code: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );

    await this.waitForUpdate(run, waitMs, /* wakeOnMeaningfulProgress */ true);
    return run.finalResult ?? this.snapshotFor(requestId, 0);
  }

  async handlePoll(rawParams: unknown): Promise<SideQuestionAskResponse> {
    const parsed = SideQuestionPollRequestSchema.safeParse(rawParams);
    if (!parsed.success) {
      return {
        status: 'error',
        code: 'invalid_request',
        error: 'Invalid sideQuestionPoll request.',
      };
    }

    const { requestId, afterSeq = 0 } = parsed.data;
    const waitMs = clampWaitMs(parsed.data.waitMs, DEFAULT_POLL_WAIT_MS);

    const finished = this.completedRuns.get(requestId);
    if (finished) {
      return finished;
    }

    const run = this.activeRun;
    if (!run || run.requestId !== requestId) {
      return {
        status: 'error',
        requestId,
        code: 'not_found',
        error: 'Side question request not found.',
      };
    }

    if (run.seq <= afterSeq && waitMs > 0) {
      await this.waitForUpdate(run, waitMs, /* wakeOnMeaningfulProgress */ false);
    }

    return run.finalResult ?? this.snapshotFor(requestId, afterSeq);
  }

  async handleCancel(rawParams: unknown): Promise<SideQuestionCancelResponse> {
    const parsed = SideQuestionCancelRequestSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        cancelled: false,
        code: 'invalid_request',
        error: 'Invalid sideQuestionCancel request.',
      };
    }

    return this.runLifecycleOp(async () => {
      const run = this.activeRun;
      if (!run || (parsed.data.requestId && run.requestId !== parsed.data.requestId)) {
        return {
          ok: true,
          cancelled: false,
          ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
        };
      }

      const requestId = run.requestId;
      run.abortController.abort(new SideQuestionError('side_question_cancelled', 'Side question cancelled'));
      this.finishRun(run, {
        status: 'cancelled',
        requestId,
        code: 'side_question_cancelled',
        error: 'Side question cancelled',
      });

      await run.providerDone;

      return {
        ok: true,
        cancelled: true,
        requestId,
      };
    });
  }

  async handleClose(rawParams?: unknown): Promise<SideQuestionCloseResponse> {
    SideQuestionCloseRequestSchema.safeParse(rawParams);
    await this.dispose();
    return {
      ok: true,
      closed: true,
    };
  }

  async dispose(): Promise<void> {
    return this.runLifecycleOp(async () => {
      const run = this.activeRun;
      if (run) {
        run.abortController.abort(new SideQuestionError('side_question_cancelled', 'Side question closed'));
        this.finishRun(run, {
          status: 'cancelled',
          requestId: run.requestId,
          code: 'side_question_cancelled',
          error: 'Side question closed',
        });
        await run.providerDone;
      }
      this.completedRuns.clear();
      if (this.provider.close) {
        try {
          await this.provider.close();
        } catch (error) {
          logger.debug('[SideQuestion] Provider close failed:', error);
        }
      }
    });
  }

  private finishRun(run: ActiveRun, result: SideQuestionAskResponse): void {
    if (run.settled) return;
    run.settled = true;
    run.finalResult = result;
    if (run.deltaNotifyTimer) {
      clearTimeout(run.deltaNotifyTimer);
      run.deltaNotifyTimer = null;
    }
    if (this.activeRun === run) {
      this.activeRun = null;
    }
    this.completedRuns.set(run.requestId, result);
    while (this.completedRuns.size > MAX_COMPLETED_RUNS) {
      const oldestKey = this.completedRuns.keys().next().value;
      if (oldestKey !== undefined) {
        this.completedRuns.delete(oldestKey);
      } else {
        break;
      }
    }
    this.notifyWaiters(run, true);
  }

  private notifyWaiters(run: ActiveRun, meaningfulProgress: boolean): void {
    for (const waiter of [...run.waiters]) {
      if (run.settled || !waiter.wakeOnProgress || meaningfulProgress) {
        run.waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }

  private waitForUpdate(run: ActiveRun, waitMs: number, onlyMeaningfulProgress: boolean): Promise<void> {
    if (run.settled || waitMs <= 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const waiter: Waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        wakeOnProgress: onlyMeaningfulProgress,
      };
      const timer = setTimeout(() => {
        run.waiters.delete(waiter);
        resolve();
      }, waitMs);
      timer.unref?.();
      run.waiters.add(waiter);
    });
  }

  private snapshotFor(requestId: string, afterSeq: number): SideQuestionAskResponse {
    const finished = this.completedRuns.get(requestId);
    if (finished) {
      return finished;
    }
    const run = this.activeRun;
    if (run && run.requestId === requestId) {
      const newProgress = run.progress.filter((event) => event.seq > afterSeq);
      return {
        status: 'running',
        requestId,
        seq: run.seq,
        ...(run.partialResponse ? { partialResponse: run.partialResponse } : {}),
        ...(newProgress.length > 0 ? { progress: newProgress } : {}),
      };
    }
    return {
      status: 'error',
      requestId,
      code: 'not_found',
      error: 'Side question request not found.',
    };
  }
}
