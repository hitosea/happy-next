/**
 * Cordis bridge for DeepSeek Harness (`dsh --profile acp`).
 *
 * Because `dsh --profile acp` supports `--patch` Cordis plugin overlays, Happy
 * mounts a minimal local Cordis plugin inside the `dsh` process that connects back
 * over a loopback TCP socket authenticated with a per-process random token:
 * 1. Steering ("插话"): `@deepseek-ai/dsh-acp` rejects concurrent `session/prompt`
 *    requests, even though `@deepseek-ai/dsh-agent` natively implements `agent.steer()`.
 * 2. Interactive tools (`mcp__happy__ask_user_question`, `mcp__happy__exit_plan_mode`):
 *    `@deepseek-ai/dsh-acp` mounts ACP MCP servers with `dsh-mcp-client`'s hardcoded
 *    60-second `toolCallTimeoutMs` (and Node's undici `fetch` has a 5-minute HTTP
 *    timeout), which causes slow user answers and plan reviews to time out. Registering
 *    these two tools directly on `ctx.tools` without `timeoutMs` removes all timeout
 *    limits and preserves `exec.callId` and `exec.signal` cancellation.
 * 3. Native manual & automatic context compaction:
 *    `dsh --profile acp` mounts `ctx.compaction`, `ctx.commands` (`/compact`), and
 *    `ctx.tokenMeter`, but `@deepseek-ai/dsh-acp` does not expose compaction over ACP.
 *    The bridge probes those optional services via `ctx.get(...)`, relays `/compact`
 *    requests/cancellations, and forwards `compaction/*` session events with live
 *    post-compaction token usage.
 *
 * If a future `dsh` release changes its internal Cordis APIs, the plugin silently
 * declines to register / connect and Happy gracefully falls back (disabling `canSteer`,
 * disabling native compaction, and keeping interactive tools on Happy's HTTP MCP server).
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import { logger } from '@/ui/logger';
import type { InteractiveQuestionItem } from '@/claude/utils/startHappyServer';

export const DEEPSEEK_STEER_PORT_ENV = 'HAPPY_DSH_STEER_PORT';
export const DEEPSEEK_STEER_TOKEN_ENV = 'HAPPY_DSH_STEER_TOKEN';
export const DEEPSEEK_INTERACTIVE_TOOLS_ENV = 'HAPPY_DSH_INTERACTIVE_TOOLS';

export interface DeepSeekSteerBridgeConfig {
  port: number;
  token: string;
  interactiveTools?: boolean;
}

export interface DeepSeekSteerAck {
  accepted: boolean;
  reason?: string;
}

export interface DeepSeekBridgeInteractiveTools {
  askUserQuestion: (input: { callId: string; questions: InteractiveQuestionItem[] }) => Promise<{ answers: Record<string, string> } | { cancelled: true }>;
  exitPlanMode: (input: { callId: string; plan: string }) => Promise<{ approved: boolean; feedback?: string }>;
  onCancel?: (callId: string) => void;
}

export interface DeepSeekCompactResult {
  status: 'compacted' | 'noop' | 'cancelled' | 'error';
  compactionId?: string;
  summary?: string;
  message?: string;
  error?: string;
  usedTokens?: number;
  contextWindow?: number;
}

export interface DeepSeekCompactionStartEvent {
  sessionId: string;
  compactionId: string;
  trigger: 'auto' | 'manual';
}

export interface DeepSeekCompactionEndEvent {
  sessionId: string;
  compactionId: string;
  trigger: 'auto' | 'manual';
  ok: boolean;
  summary?: string;
  error?: string;
  usedTokens?: number;
  contextWindow?: number;
}

export interface DeepSeekCompactionCallbacks {
  onStart?: (event: DeepSeekCompactionStartEvent) => void;
  onEnd?: (event: DeepSeekCompactionEndEvent) => void;
}

type PendingAck = {
  resolve: (ack: DeepSeekSteerAck) => void;
  timer: NodeJS.Timeout;
  pendingId: string;
};

type PendingCompaction = {
  sessionId: string;
  resolve: (result: DeepSeekCompactResult) => void;
  cleanup: () => void;
  cancelTimer?: NodeJS.Timeout;
};

type PluginMessage =
  | { type: 'hello'; token?: string; interactiveTools?: boolean; canCompact?: boolean }
  | { type: 'steer_ack'; requestId?: string; accepted?: boolean; reason?: string }
  | { type: 'steer_result'; pendingId?: string; outcome?: 'read' | 'dropped' }
  | { type: 'tool_call'; requestId?: string; tool?: string; callId?: string; args?: unknown }
  | { type: 'tool_cancel'; requestId?: string; callId?: string }
  | {
    type: 'compact_result';
    requestId?: string;
    status?: 'compacted' | 'noop' | 'cancelled' | 'error';
    compactionId?: string;
    summary?: string;
    message?: string;
    error?: string;
    usedTokens?: number;
    contextWindow?: number;
  }
  | {
    type: 'compaction_start';
    sessionId?: string;
    compactionId?: string;
    trigger?: 'auto' | 'manual';
  }
  | {
    type: 'compaction_end';
    sessionId?: string;
    compactionId?: string;
    trigger?: 'auto' | 'manual';
    ok?: boolean;
    summary?: string;
    error?: string;
    usedTokens?: number;
    contextWindow?: number;
  };

const STEER_ACK_TIMEOUT_MS = 5_000;
const HANDSHAKE_TIMEOUT_MS = 500;
const COMPACT_CANCEL_GRACE_MS = 5_000;
const MAX_SEEN_COMPACTION_IDS = 200;

function parseInteractiveQuestions(args: unknown): { ok: true; questions: InteractiveQuestionItem[] } | { ok: false; error: string } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'Invalid arguments: expected an object with a non-empty `questions` array.' };
  }
  const rawQuestions = (args as { questions?: unknown }).questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return { ok: false, error: 'Invalid arguments: `questions` must be a non-empty array.' };
  }
  const questions: InteractiveQuestionItem[] = [];
  for (let i = 0; i < rawQuestions.length; i++) {
    const entry = rawQuestions[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return { ok: false, error: `Invalid arguments: questions[${i}] must be an object.` };
    }
    const q = entry as Record<string, unknown>;
    if (typeof q.question !== 'string' || !q.question.trim()) {
      return { ok: false, error: `Invalid arguments: questions[${i}].question must be a non-empty string.` };
    }
    if (typeof q.header !== 'string') {
      return { ok: false, error: `Invalid arguments: questions[${i}].header must be a string.` };
    }
    if (!Array.isArray(q.options) || q.options.length < 2) {
      return { ok: false, error: `Invalid arguments: questions[${i}].options must contain at least 2 choices.` };
    }
    const options: Array<{ label: string; description: string }> = [];
    for (let j = 0; j < q.options.length; j++) {
      const opt = q.options[j];
      if (!opt || typeof opt !== 'object' || Array.isArray(opt)) {
        return { ok: false, error: `Invalid arguments: questions[${i}].options[${j}] must be an object.` };
      }
      const o = opt as Record<string, unknown>;
      if (typeof o.label !== 'string' || !o.label.trim()) {
        return { ok: false, error: `Invalid arguments: questions[${i}].options[${j}].label must be a non-empty string.` };
      }
      options.push({
        label: o.label,
        description: typeof o.description === 'string' ? o.description : '',
      });
    }
    questions.push({
      question: q.question,
      header: q.header,
      options,
      multiSelect: q.multiSelect === true,
    });
  }
  return { ok: true, questions };
}

function parsePlanArg(args: unknown): { ok: true; plan: string } | { ok: false; error: string } {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: 'Invalid arguments: expected an object with a `plan` string.' };
  }
  const plan = (args as { plan?: unknown }).plan;
  if (typeof plan !== 'string' || !plan.trim()) {
    return { ok: false, error: 'Invalid arguments: `plan` must be a non-empty Markdown string.' };
  }
  return { ok: true, plan };
}

/**
 * Renders the self-contained ESM Cordis plugin injected into `dsh --profile acp`
 * via `--patch`. Uses only Node built-ins and never writes to stdout (which is
 * owned exclusively by ACP JSON-RPC).
 */
export function renderDeepSeekSteerPluginSource(): string {
  return `import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const name = 'happy-steer-bridge';
export const inject = ['agents', 'tools'];

export async function apply(ctx) {
  try {
    const port = Number(process.env.${DEEPSEEK_STEER_PORT_ENV});
    const token = process.env.${DEEPSEEK_STEER_TOKEN_ENV};
    const wantInteractiveTools = process.env.${DEEPSEEK_INTERACTIVE_TOOLS_ENV} === '1';
    if (!Number.isInteger(port) || port <= 0 || !token) return;
    if (!ctx || !ctx.agents || typeof ctx.agents.get !== 'function') return;

    const tracked = new Map();
    const inFlightTools = new Map();
    const inFlightCompactions = new Map();
    const compactionsById = new Map();
    const toolDisposers = [];
    let interactiveToolsRegistered = false;
    let handshakeAcked = false;

    const MAX_TRACKED_COMPACTIONS = ${MAX_SEEN_COMPACTION_IDS};

    const getOptionalService = (serviceName) => {
      try {
        if (typeof ctx.get === 'function') {
          const svc = ctx.get(serviceName);
          if (svc) return svc;
        }
      } catch {
        // Ignore optional service lookup errors.
      }
      try {
        return ctx[serviceName];
      } catch {
        return undefined;
      }
    };

    const probeCanCompact = () => {
      try {
        const commands = getOptionalService('commands');
        if (commands && typeof commands.execute === 'function') return true;
        const compaction = getOptionalService('compaction');
        if (compaction && typeof compaction.compactNow === 'function') return true;
      } catch {
        // Ignore capability probe errors.
      }
      return false;
    };

    const extractSummaryText = (summary) => {
      try {
        if (typeof summary === 'string') return summary.trim();
        if (!Array.isArray(summary)) return '';
        return summary
          .map((block) => (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
          .join('')
          .trim();
      } catch {
        return '';
      }
    };

    const measureContext = (session) => {
      const result = {};
      if (!session) return result;
      try {
        const meter = getOptionalService('tokenMeter');
        if (meter && typeof meter.measure === 'function') {
          const measured = meter.measure(session);
          if (measured && typeof measured.totalTokens === 'number' && Number.isFinite(measured.totalTokens) && measured.totalTokens >= 0) {
            result.usedTokens = measured.totalTokens;
          }
        }
      } catch {
        // Ignore tokenMeter measurement errors.
      }
      try {
        let contextWindow = typeof session.requestContext === 'function' ? session.requestContext()?.contextWindow : undefined;
        if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 0) {
          const meter = getOptionalService('tokenMeter');
          if (meter && typeof meter.contextPressure === 'function') {
            contextWindow = meter.contextPressure(session)?.contextWindow;
          }
        }
        if (typeof contextWindow === 'number' && Number.isFinite(contextWindow) && contextWindow > 0) {
          result.contextWindow = contextWindow;
        }
      } catch {
        // Ignore contextWindow lookup errors.
      }
      return result;
    };

    const rememberCompaction = (compactionId, entry) => {
      compactionsById.set(compactionId, entry);
      while (compactionsById.size > MAX_TRACKED_COMPACTIONS) {
        const oldestKey = compactionsById.keys().next().value;
        if (oldestKey === undefined) break;
        compactionsById.delete(oldestKey);
      }
    };

    const resolveSessionId = (session) => {
      try {
        if (typeof session?.id === 'string' && session.id) return session.id;
      } catch {
        // Ignore.
      }
      return '';
    };

    const isCancellationError = (error, signal) => {
      if (signal?.aborted) return true;
      if (!error || typeof error !== 'object') return false;
      if (error.name === 'AbortError') return true;
      if (error.code === 'cancelled') return true;
      return false;
    };

    const abortAllInFlightCompactions = () => {
      for (const [requestId, pending] of [...inFlightCompactions.entries()]) {
        inFlightCompactions.delete(requestId);
        try {
          pending.ac.abort();
        } catch {
          // Ignore abort errors during teardown.
        }
      }
    };

    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.unref?.();

    const send = (payload) => {
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(JSON.stringify(payload) + '\\n');
          return true;
        }
      } catch {
        // Ignore transport errors during teardown.
      }
      return false;
    };

    const disposeInteractiveTools = () => {
      interactiveToolsRegistered = false;
      while (toolDisposers.length > 0) {
        try {
          toolDisposers.pop()?.();
        } catch {
          // Ignore disposal errors.
        }
      }
    };

    const rejectAllInFlightTools = (message) => {
      for (const [requestId, pending] of [...inFlightTools.entries()]) {
        inFlightTools.delete(requestId);
        pending.cleanup();
        pending.reject(new Error(message));
      }
    };

    const invokeInteractiveTool = (tool, args, exec) => {
      if (socket.destroyed || !socket.writable) {
        return Promise.reject(new Error('Happy interactive bridge is not connected'));
      }
      if (exec?.signal?.aborted) {
        return Promise.reject(new Error('Tool call aborted'));
      }
      const requestId = randomUUID();
      const callId = typeof exec?.callId === 'string' && exec.callId ? exec.callId : requestId;
      return new Promise((resolve, reject) => {
        const signal = exec?.signal;
        const onAbort = () => {
          if (!inFlightTools.delete(requestId)) return;
          send({ type: 'tool_cancel', requestId, callId });
          reject(new Error('Tool call aborted'));
        };
        const cleanup = () => {
          signal?.removeEventListener?.('abort', onAbort);
        };
        signal?.addEventListener?.('abort', onAbort, { once: true });
        inFlightTools.set(requestId, { resolve, reject, cleanup });
        if (!send({ type: 'tool_call', requestId, tool, callId, args })) {
          inFlightTools.delete(requestId);
          cleanup();
          reject(new Error('Failed to send interactive tool request to Happy bridge'));
        }
      });
    };

    if (wantInteractiveTools && ctx.tools && typeof ctx.tools.register === 'function') {
      try {
        toolDisposers.push(ctx.tools.register({
          name: 'mcp__happy__ask_user_question',
          description: 'Ask the user one or more structured multiple-choice questions to clarify requirements or gather decisions, and wait for their answers.',
          parameters: {
            type: 'object',
            properties: {
              questions: {
                type: 'array',
                description: 'Questions to present to the user',
                items: {
                  type: 'object',
                  properties: {
                    question: { type: 'string', description: 'The clear, specific question to ask the user' },
                    header: { type: 'string', description: 'Short label (max 12 chars) shown as a header chip' },
                    options: {
                      type: 'array',
                      description: 'Available choices (the UI automatically adds an Other option)',
                      items: {
                        type: 'object',
                        properties: {
                          label: { type: 'string', description: 'Concise option label' },
                          description: { type: 'string', description: 'Explanation of what this option means' },
                        },
                        required: ['label', 'description'],
                      },
                    },
                    multiSelect: { type: 'boolean', default: false, description: 'Whether the user may select multiple options' },
                  },
                  required: ['question', 'header', 'options'],
                },
              },
            },
            required: ['questions'],
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                answers: { type: 'object', additionalProperties: true },
              },
              required: ['answers'],
              additionalProperties: false,
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
            },
          },
          execute(args, exec) {
            return invokeInteractiveTool('ask_user_question', args, exec);
          },
        }));

        toolDisposers.push(ctx.tools.register({
          name: 'mcp__happy__exit_plan_mode',
          description: 'Submit the completed implementation plan in Markdown for user review and approval before making changes.',
          parameters: {
            type: 'object',
            properties: {
              plan: { type: 'string', description: 'The complete implementation plan in Markdown, starting with a # title' },
            },
            required: ['plan'],
          },
          output: {
            schema: {
              type: 'object',
              properties: {
                approved: { type: 'boolean' },
                message: { type: 'string' },
              },
              required: ['approved', 'message'],
              additionalProperties: false,
            },
            render(_args, value) {
              return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
            },
          },
          execute(args, exec) {
            return invokeInteractiveTool('exit_plan_mode', args, exec);
          },
        }));

        interactiveToolsRegistered = true;
      } catch {
        disposeInteractiveTools();
      }
    }

    const reportOutcome = (messageId, outcome, defer) => {
      const entry = tracked.get(messageId);
      if (!entry) return;
      tracked.delete(messageId);
      const emit = () => send({ type: 'steer_result', pendingId: entry.pendingId, outcome });
      if (defer) {
        setImmediate(emit);
      } else {
        emit();
      }
    };

    if (typeof ctx.on === 'function') {
      ctx.on('agent/inbox/claimed', (payload) => {
        const messageId = payload?.message?.id;
        if (typeof messageId === 'string') {
          // Defer by one tick so preceding session/event updates queued in dsh-acp flush first.
          reportOutcome(messageId, 'read', true);
        }
      });

      ctx.on('agent/inbox/discarded', (payload) => {
        const messageId = payload?.message?.id;
        if (typeof messageId === 'string') {
          reportOutcome(messageId, 'dropped', false);
        }
      });

      ctx.on('agent/status', (payload) => {
        if (payload?.status !== 'idle') return;
        const idleSessionId = payload?.agent?.session?.id ?? payload?.agent?.id;
        if (typeof idleSessionId !== 'string') return;
        setImmediate(() => {
          for (const [messageId, entry] of [...tracked.entries()]) {
            if (entry.sessionId === idleSessionId) {
              reportOutcome(messageId, 'dropped', false);
            }
          }
        });
      });

      ctx.on('session/event', (session, event) => {
        try {
          const type = event?.type;
          if (type !== 'compaction/start' && type !== 'compaction/summary' && type !== 'compaction/end') return;
          const data = event?.data;
          if (!data || typeof data !== 'object') return;
          const compactionId = typeof data.compactionId === 'string' && data.compactionId ? data.compactionId : '';
          if (!compactionId) return;
          const sessionId = resolveSessionId(session);

          if (type === 'compaction/start') {
            const existing = compactionsById.get(compactionId);
            if (existing?.started) return;
            const trigger = data.turn === null || data.turn === undefined ? 'manual' : 'auto';
            rememberCompaction(compactionId, {
              sessionId,
              trigger,
              started: true,
              ended: existing?.ended === true,
              summary: existing?.summary ?? '',
            });
            if (trigger === 'manual') {
              for (const pending of inFlightCompactions.values()) {
                if (!pending.compactionId && (!sessionId || pending.sessionId === sessionId)) {
                  pending.compactionId = compactionId;
                  break;
                }
              }
            }
            send({ type: 'compaction_start', sessionId, compactionId, trigger });
            return;
          }

          if (type === 'compaction/summary') {
            const summaryText = extractSummaryText(data.summary);
            const existing = compactionsById.get(compactionId);
            const entry = existing ?? {
              sessionId,
              trigger: 'auto',
              started: false,
              ended: false,
              summary: '',
            };
            if (summaryText) entry.summary = summaryText;
            if (!entry.sessionId && sessionId) entry.sessionId = sessionId;
            rememberCompaction(compactionId, entry);
            for (const pending of inFlightCompactions.values()) {
              if (pending.compactionId === compactionId || (!pending.compactionId && sessionId && pending.sessionId === sessionId)) {
                pending.compactionId = compactionId;
                if (summaryText) pending.summary = summaryText;
                break;
              }
            }
            return;
          }

          if (type === 'compaction/end') {
            const existing = compactionsById.get(compactionId);
            if (existing?.ended) return;
            const trigger = existing?.trigger ?? (data.turn === null || data.turn === undefined ? 'manual' : 'auto');
            const summary = existing?.summary || '';
            const resolvedSessionId = existing?.sessionId || sessionId;
            rememberCompaction(compactionId, {
              sessionId: resolvedSessionId,
              trigger,
              started: existing?.started === true,
              ended: true,
              summary,
            });
            const errorText = typeof data.error === 'string' && data.error ? data.error : undefined;
            const ok = !errorText;
            const metrics = ok ? measureContext(session) : {};
            send({
              type: 'compaction_end',
              sessionId: resolvedSessionId,
              compactionId,
              trigger,
              ok,
              ...(summary ? { summary } : {}),
              ...(errorText ? { error: errorText } : {}),
              ...metrics,
            });
          }
        } catch {
          // Never interfere with dsh session events.
        }
      });
    }

    const handleCompactRequest = async (requestId, sessionId) => {
      const ac = new AbortController();
      const pending = { ac, sessionId, compactionId: '', summary: '' };
      inFlightCompactions.set(requestId, pending);
      try {
        const agent = ctx.agents.get(sessionId);
        if (!agent) {
          send({ type: 'compact_result', requestId, status: 'error', error: 'DeepSeek session is not active' });
          return;
        }
        const session = agent.session;
        const commands = getOptionalService('commands');
        const compaction = getOptionalService('compaction');

        let handled = false;
        if (commands && typeof commands.execute === 'function') {
          const execution = await commands.execute(agent, '/compact', [], ac.signal);
          if (execution !== undefined) {
            handled = true;
            const cmdResult = execution?.result;
            if (cmdResult?.kind === 'success') {
              if (cmdResult.sourceEventSeq !== undefined) {
                let summary = pending.summary;
                let compactionId = pending.compactionId;
                if ((!summary || !compactionId) && session && typeof session.eventAt === 'function') {
                  try {
                    const sourceEvent = session.eventAt(cmdResult.sourceEventSeq);
                    if (sourceEvent?.data) {
                      if (!compactionId && typeof sourceEvent.data.compactionId === 'string') {
                        compactionId = sourceEvent.data.compactionId;
                      }
                      if (!summary) {
                        summary = extractSummaryText(sourceEvent.data.summary);
                      }
                    }
                  } catch {
                    // Ignore event lookup errors.
                  }
                }
                if (!summary && compactionId) {
                  summary = compactionsById.get(compactionId)?.summary ?? '';
                }
                const metrics = measureContext(session);
                send({
                  type: 'compact_result',
                  requestId,
                  status: 'compacted',
                  ...(compactionId ? { compactionId } : {}),
                  ...(summary ? { summary } : {}),
                  ...(typeof cmdResult.text === 'string' && cmdResult.text ? { message: cmdResult.text } : {}),
                  ...metrics,
                });
              } else {
                const metrics = measureContext(session);
                send({
                  type: 'compact_result',
                  requestId,
                  status: 'noop',
                  message: typeof cmdResult.text === 'string' && cmdResult.text ? cmdResult.text : 'No compactable history yet.',
                  ...metrics,
                });
              }
            } else if (cmdResult?.kind === 'error') {
              const errText = typeof cmdResult.text === 'string' && cmdResult.text ? cmdResult.text : 'Compaction failed';
              const cancelled = ac.signal.aborted || errText === 'Compaction cancelled.';
              send({
                type: 'compact_result',
                requestId,
                status: cancelled ? 'cancelled' : 'error',
                ...(cancelled ? { message: errText } : { error: errText }),
              });
            } else {
              send({ type: 'compact_result', requestId, status: 'error', error: 'Unexpected compaction command result' });
            }
          }
        }

        if (!handled) {
          if (!compaction || typeof compaction.compactNow !== 'function') {
            send({ type: 'compact_result', requestId, status: 'error', error: 'Compaction capability is unavailable' });
            return;
          }
          const compactRes = await compaction.compactNow(agent, ac.signal);
          if (compactRes === null || compactRes === undefined) {
            const metrics = measureContext(session);
            send({
              type: 'compact_result',
              requestId,
              status: 'noop',
              message: 'No compactable history yet.',
              ...metrics,
            });
          } else {
            const compactionId = typeof compactRes.compactionId === 'string' && compactRes.compactionId
              ? compactRes.compactionId
              : pending.compactionId;
            const summary = extractSummaryText(compactRes.summary)
              || pending.summary
              || (compactionId ? compactionsById.get(compactionId)?.summary ?? '' : '');
            const metrics = measureContext(session);
            send({
              type: 'compact_result',
              requestId,
              status: 'compacted',
              ...(compactionId ? { compactionId } : {}),
              ...(summary ? { summary } : {}),
              ...metrics,
            });
          }
        }
      } catch (error) {
        if (isCancellationError(error, ac.signal)) {
          send({ type: 'compact_result', requestId, status: 'cancelled', message: 'Compaction cancelled.' });
        } else {
          send({
            type: 'compact_result',
            requestId,
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        inFlightCompactions.delete(requestId);
      }
    };

    let resolveHandshake;
    const handshakePromise = new Promise((resolve) => {
      resolveHandshake = resolve;
    });
    const handshakeTimer = setTimeout(() => {
      if (!handshakeAcked) {
        // Fall back to HTTP MCP if the bridge handshake did not complete in time.
        disposeInteractiveTools();
      }
      resolveHandshake();
    }, ${HANDSHAKE_TIMEOUT_MS});
    handshakeTimer.unref?.();

    const finishHandshake = (acked) => {
      clearTimeout(handshakeTimer);
      if (acked) {
        handshakeAcked = true;
      } else if (!handshakeAcked) {
        disposeInteractiveTools();
      }
      resolveHandshake();
    };

    let buffer = '';
    socket.on('connect', () => {
      send({
        type: 'hello',
        token,
        interactiveTools: interactiveToolsRegistered,
        canCompact: probeCanCompact(),
      });
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg?.type === 'hello_ack') {
          finishHandshake(true);
          continue;
        }
        if (msg?.type === 'tool_result' && typeof msg.requestId === 'string') {
          const pending = inFlightTools.get(msg.requestId);
          if (pending) {
            inFlightTools.delete(msg.requestId);
            pending.cleanup();
            if (msg.ok === true) {
              pending.resolve(msg.data);
            } else {
              pending.reject(new Error(typeof msg.error === 'string' && msg.error ? msg.error : 'Interactive tool call failed'));
            }
          }
          continue;
        }
        if (msg?.type === 'compact' && typeof msg.requestId === 'string') {
          const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          void handleCompactRequest(msg.requestId, sessionId);
          continue;
        }
        if (msg?.type === 'compact_cancel') {
          try {
            if (typeof msg.requestId === 'string' && msg.requestId) {
              inFlightCompactions.get(msg.requestId)?.ac.abort();
            } else {
              for (const pending of inFlightCompactions.values()) {
                pending.ac.abort();
              }
            }
          } catch {
            // Ignore cancellation errors.
          }
          continue;
        }
        if (msg?.type !== 'steer') continue;
        const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const pendingId = typeof msg.pendingId === 'string' ? msg.pendingId : '';
        const text = typeof msg.text === 'string' ? msg.text : '';
        try {
          const agent = ctx.agents.get(sessionId);
          if (!agent || typeof agent.steer !== 'function') {
            send({ type: 'steer_ack', requestId, accepted: false, reason: 'unavailable' });
            continue;
          }
          if (agent.status !== 'running') {
            send({ type: 'steer_ack', requestId, accepted: false, reason: 'not_running' });
            continue;
          }
          const messageId = randomUUID();
          const userMessage = Object.freeze({
            id: messageId,
            role: 'user',
            content: Object.freeze([Object.freeze({ type: 'text', text })]),
            source: Object.freeze({ kind: 'user' }),
          });
          tracked.set(messageId, { pendingId, sessionId });
          try {
            agent.steer(userMessage);
          } catch {
            tracked.delete(messageId);
            send({ type: 'steer_ack', requestId, accepted: false, reason: 'steer_failed' });
            continue;
          }
          send({ type: 'steer_ack', requestId, accepted: true });
        } catch {
          send({ type: 'steer_ack', requestId, accepted: false, reason: 'error' });
        }
      }
    });

    socket.on('close', () => {
      finishHandshake(false);
      rejectAllInFlightTools('Happy interactive bridge disconnected');
      abortAllInFlightCompactions();
    });

    socket.on('error', () => {
      // Never crash dsh if Happy closes the bridge socket.
      finishHandshake(false);
    });

    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        clearTimeout(handshakeTimer);
        disposeInteractiveTools();
        rejectAllInFlightTools('Happy interactive bridge disposed');
        abortAllInFlightCompactions();
        compactionsById.clear();
        tracked.clear();
        try {
          socket.destroy();
        } catch {
          // Ignore close errors.
        }
      }, 'happy-steer-bridge.socket');
    }

    await handshakePromise;
  } catch {
    // Gracefully degrade if dsh internals change.
  }
}
`;
}

function tokensEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Loopback TCP bridge hosted by Happy CLI to communicate with the Cordis plugin
 * running inside `dsh --profile acp` (for mid-turn steering and timeout-free
 * interactive tools).
 */
export class DeepSeekSteerBridge {
  readonly port: number;
  readonly token: string;

  private readonly server: Server;
  private socket: Socket | null = null;
  private ready = false;
  private interactiveToolsReady = false;
  private canCompactReady = false;
  private closed = false;
  private readonly pendingAcks = new Map<string, PendingAck>();
  private readonly inFlightSteers = new Set<string>();
  private readonly pendingCompactions = new Map<string, PendingCompaction>();
  private readonly seenCompactionStartIds = new Set<string>();
  private readonly seenCompactionEndIds = new Set<string>();

  private constructor(
    server: Server,
    port: number,
    token: string,
    private readonly opts: {
      onReady?: () => void;
      onDisconnect?: () => void;
      onResult: (pendingId: string, outcome: 'read' | 'dropped') => void;
      interactiveTools?: DeepSeekBridgeInteractiveTools;
      compaction?: DeepSeekCompactionCallbacks;
    },
  ) {
    this.server = server;
    this.port = port;
    this.token = token;
    this.server.on('connection', (socket) => this.handleConnection(socket));
  }

  static async create(opts: {
    onReady?: () => void;
    onDisconnect?: () => void;
    onResult: (pendingId: string, outcome: 'read' | 'dropped') => void;
    interactiveTools?: DeepSeekBridgeInteractiveTools;
    compaction?: DeepSeekCompactionCallbacks;
  }): Promise<DeepSeekSteerBridge> {
    const token = randomBytes(32).toString('hex');
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    server.unref();
    const addr = server.address() as AddressInfo;
    return new DeepSeekSteerBridge(server, addr.port, token, opts);
  }

  get config(): DeepSeekSteerBridgeConfig {
    return {
      port: this.port,
      token: this.token,
      ...(this.opts.interactiveTools ? { interactiveTools: true } : {}),
    };
  }

  isReady(): boolean {
    return this.ready && !this.closed && this.socket !== null && !this.socket.destroyed;
  }

  /** Whether the connected Cordis plugin registered interactive tools natively without MCP timeouts. */
  hasInteractiveTools(): boolean {
    return this.isReady() && this.interactiveToolsReady;
  }

  /** Whether the connected Cordis plugin exposes native compaction (`ctx.commands` or `ctx.compaction`). */
  hasCompaction(): boolean {
    return this.isReady() && this.canCompactReady;
  }

  async compact(sessionId: string, signal?: AbortSignal): Promise<DeepSeekCompactResult> {
    if (signal?.aborted) {
      return { status: 'cancelled', message: 'Compaction cancelled.' };
    }
    if (!this.isReady() || !this.socket || !this.canCompactReady) {
      return { status: 'error', error: 'Compaction bridge is not ready' };
    }

    const requestId = randomUUID();
    return await new Promise<DeepSeekCompactResult>((resolve) => {
      const finish = (result: DeepSeekCompactResult) => {
        const entry = this.pendingCompactions.get(requestId);
        if (!entry) return;
        this.pendingCompactions.delete(requestId);
        if (entry.cancelTimer) clearTimeout(entry.cancelTimer);
        entry.cleanup();
        resolve(result);
      };

      const onAbort = () => {
        const entry = this.pendingCompactions.get(requestId);
        if (!entry) return;
        if (this.socket) {
          this.writeToSocket(this.socket, { type: 'compact_cancel', requestId });
        }
        if (!entry.cancelTimer) {
          entry.cancelTimer = setTimeout(() => {
            finish({ status: 'cancelled', message: 'Compaction cancelled.' });
          }, COMPACT_CANCEL_GRACE_MS);
          entry.cancelTimer.unref?.();
        }
      };

      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
      };

      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingCompactions.set(requestId, { sessionId, resolve: finish, cleanup });

      try {
        this.socket!.write(`${JSON.stringify({ type: 'compact', requestId, sessionId })}\n`);
      } catch (error) {
        logger.debug('[DeepSeek] Failed writing compact request to bridge socket', error);
        finish({ status: 'error', error: 'Failed to send compaction request' });
      }
    });
  }

  /** Cancels any in-flight manual compaction requests on the bridge. */
  cancelCompact(): void {
    if (this.pendingCompactions.size === 0) return;
    for (const [requestId, entry] of [...this.pendingCompactions.entries()]) {
      if (this.socket) {
        this.writeToSocket(this.socket, { type: 'compact_cancel', requestId });
      }
      if (!entry.cancelTimer) {
        entry.cancelTimer = setTimeout(() => {
          entry.resolve({ status: 'cancelled', message: 'Compaction cancelled.' });
        }, COMPACT_CANCEL_GRACE_MS);
        entry.cancelTimer.unref?.();
      }
    }
  }

  async steer(sessionId: string, pendingId: string, text: string): Promise<DeepSeekSteerAck> {
    if (!this.isReady() || !this.socket) {
      return { accepted: false, reason: 'not_ready' };
    }

    const requestId = randomUUID();
    this.inFlightSteers.add(pendingId);

    return await new Promise<DeepSeekSteerAck>((resolve) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(requestId);
        this.inFlightSteers.delete(pendingId);
        resolve({ accepted: false, reason: 'timeout' });
      }, STEER_ACK_TIMEOUT_MS);
      timer.unref?.();

      this.pendingAcks.set(requestId, { resolve, timer, pendingId });

      try {
        this.socket!.write(`${JSON.stringify({ type: 'steer', requestId, sessionId, pendingId, text })}\n`);
      } catch (error) {
        logger.debug('[DeepSeek] Failed writing steer request to bridge socket', error);
        clearTimeout(timer);
        this.pendingAcks.delete(requestId);
        this.inFlightSteers.delete(pendingId);
        resolve({ accepted: false, reason: 'write_failed' });
      }
    });
  }

  /** Reports every still-unread steered message as `dropped` (e.g. when a turn ends or process exits). */
  dropUnread(): void {
    if (this.inFlightSteers.size === 0) return;
    const pending = [...this.inFlightSteers];
    this.inFlightSteers.clear();
    for (const pendingId of pending) {
      this.opts.onResult(pendingId, 'dropped');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.interactiveToolsReady = false;
    this.canCompactReady = false;
    this.rejectPendingAcks('closed');
    this.resolvePendingCompactions('Compaction bridge closed');
    this.dropUnread();
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        // Ignore teardown errors.
      }
      this.socket = null;
    }
    try {
      this.server.close();
    } catch {
      // Ignore teardown errors.
    }
  }

  private writeToSocket(socket: Socket, payload: Record<string, unknown>): void {
    try {
      if (!socket.destroyed && socket.writable) {
        socket.write(`${JSON.stringify(payload)}\n`);
      }
    } catch (error) {
      logger.debug('[DeepSeek] Failed writing message to bridge socket', error);
    }
  }

  private async handleInteractiveToolCall(
    socket: Socket,
    requestId: string,
    tool: string,
    callId: string,
    args: unknown,
  ): Promise<void> {
    const handlers = this.opts.interactiveTools;
    if (!handlers) {
      this.writeToSocket(socket, { type: 'tool_result', requestId, ok: false, error: 'Interactive tools are not configured' });
      return;
    }

    try {
      if (tool === 'ask_user_question') {
        const parsed = parseInteractiveQuestions(args);
        if (!parsed.ok) {
          this.writeToSocket(socket, { type: 'tool_result', requestId, ok: false, error: parsed.error });
          return;
        }
        const result = await handlers.askUserQuestion({ callId, questions: parsed.questions });
        if ('cancelled' in result) {
          this.writeToSocket(socket, {
            type: 'tool_result',
            requestId,
            ok: false,
            error: 'The user cancelled or dismissed the question',
          });
          return;
        }
        this.writeToSocket(socket, { type: 'tool_result', requestId, ok: true, data: result });
        return;
      }

      if (tool === 'exit_plan_mode') {
        const parsed = parsePlanArg(args);
        if (!parsed.ok) {
          this.writeToSocket(socket, { type: 'tool_result', requestId, ok: false, error: parsed.error });
          return;
        }
        const result = await handlers.exitPlanMode({ callId, plan: parsed.plan });
        if (!result.approved) {
          this.writeToSocket(socket, {
            type: 'tool_result',
            requestId,
            ok: false,
            error: result.feedback || 'The user rejected the plan and wants revisions. Remain in plan mode and update the plan.',
          });
          return;
        }
        this.writeToSocket(socket, {
          type: 'tool_result',
          requestId,
          ok: true,
          data: { approved: true, message: 'Plan approved by user. You may now proceed with implementation.' },
        });
        return;
      }

      this.writeToSocket(socket, { type: 'tool_result', requestId, ok: false, error: `Unknown interactive tool: ${tool}` });
    } catch (error) {
      this.writeToSocket(socket, {
        type: 'tool_result',
        requestId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private handleConnection(socket: Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    socket.unref();
    let authenticated = false;
    let buffer = '';

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: PluginMessage;
        try {
          msg = JSON.parse(line) as PluginMessage;
        } catch {
          continue;
        }

        if (!authenticated) {
          if (msg.type === 'hello' && typeof msg.token === 'string' && tokensEqual(this.token, msg.token)) {
            authenticated = true;
            if (this.socket && this.socket !== socket) {
              this.socket.destroy();
            }
            this.socket = socket;
            const wasReady = this.ready;
            this.ready = true;
            this.interactiveToolsReady = Boolean(this.opts.interactiveTools && msg.interactiveTools === true);
            this.canCompactReady = msg.canCompact === true;
            this.writeToSocket(socket, { type: 'hello_ack' });
            logger.debug('[DeepSeek] Bridge plugin connected', {
              interactiveToolsReady: this.interactiveToolsReady,
              canCompactReady: this.canCompactReady,
            });
            if (!wasReady) {
              this.opts.onReady?.();
            }
          } else {
            socket.destroy();
            return;
          }
          continue;
        }

        if (msg.type === 'steer_ack' && typeof msg.requestId === 'string') {
          const pending = this.pendingAcks.get(msg.requestId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingAcks.delete(msg.requestId);
            const accepted = msg.accepted === true;
            if (!accepted) {
              this.inFlightSteers.delete(pending.pendingId);
            }
            pending.resolve({ accepted, reason: msg.reason });
          }
          continue;
        }

        if (msg.type === 'steer_result' && typeof msg.pendingId === 'string' && (msg.outcome === 'read' || msg.outcome === 'dropped')) {
          if (this.inFlightSteers.delete(msg.pendingId)) {
            this.opts.onResult(msg.pendingId, msg.outcome);
          }
          continue;
        }

        if (msg.type === 'tool_call' && typeof msg.requestId === 'string' && typeof msg.tool === 'string') {
          const callId = typeof msg.callId === 'string' && msg.callId ? msg.callId : msg.requestId;
          void this.handleInteractiveToolCall(socket, msg.requestId, msg.tool, callId, msg.args);
          continue;
        }

        if (msg.type === 'tool_cancel' && typeof msg.callId === 'string' && msg.callId) {
          this.opts.interactiveTools?.onCancel?.(msg.callId);
          continue;
        }

        if (msg.type === 'compact_result' && typeof msg.requestId === 'string') {
          if (typeof msg.compactionId === 'string' && msg.compactionId) {
            this.rememberSeenId(this.seenCompactionStartIds, msg.compactionId);
            this.rememberSeenId(this.seenCompactionEndIds, msg.compactionId);
          }
          const pending = this.pendingCompactions.get(msg.requestId);
          if (pending) {
            const status = msg.status === 'compacted' || msg.status === 'noop' || msg.status === 'cancelled' || msg.status === 'error'
              ? msg.status
              : 'error';
            pending.resolve({
              status,
              ...(typeof msg.compactionId === 'string' && msg.compactionId ? { compactionId: msg.compactionId } : {}),
              ...(typeof msg.summary === 'string' ? { summary: msg.summary } : {}),
              ...(typeof msg.message === 'string' ? { message: msg.message } : {}),
              ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
              ...(typeof msg.usedTokens === 'number' && Number.isFinite(msg.usedTokens) ? { usedTokens: msg.usedTokens } : {}),
              ...(typeof msg.contextWindow === 'number' && Number.isFinite(msg.contextWindow) ? { contextWindow: msg.contextWindow } : {}),
            });
          }
          continue;
        }

        if (msg.type === 'compaction_start' && typeof msg.compactionId === 'string' && msg.compactionId) {
          const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          const trigger: 'auto' | 'manual' = msg.trigger === 'manual' ? 'manual' : 'auto';
          if (!this.rememberSeenId(this.seenCompactionStartIds, msg.compactionId)) continue;
          if (trigger === 'manual' && this.hasPendingManualCompaction(sessionId)) continue;
          this.opts.compaction?.onStart?.({
            sessionId,
            compactionId: msg.compactionId,
            trigger,
          });
          continue;
        }

        if (msg.type === 'compaction_end' && typeof msg.compactionId === 'string' && msg.compactionId) {
          const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
          const trigger: 'auto' | 'manual' = msg.trigger === 'manual' ? 'manual' : 'auto';
          if (!this.rememberSeenId(this.seenCompactionEndIds, msg.compactionId)) continue;
          if (trigger === 'manual' && this.hasPendingManualCompaction(sessionId)) continue;
          this.opts.compaction?.onEnd?.({
            sessionId,
            compactionId: msg.compactionId,
            trigger,
            ok: msg.ok === true,
            ...(typeof msg.summary === 'string' ? { summary: msg.summary } : {}),
            ...(typeof msg.error === 'string' ? { error: msg.error } : {}),
            ...(typeof msg.usedTokens === 'number' && Number.isFinite(msg.usedTokens) ? { usedTokens: msg.usedTokens } : {}),
            ...(typeof msg.contextWindow === 'number' && Number.isFinite(msg.contextWindow) ? { contextWindow: msg.contextWindow } : {}),
          });
        }
      }
    });

    const handleClose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.interactiveToolsReady = false;
      this.canCompactReady = false;
      this.rejectPendingAcks('disconnected');
      this.resolvePendingCompactions('Compaction bridge disconnected');
      this.dropUnread();
      if (!this.closed) {
        this.opts.onDisconnect?.();
      }
    };

    socket.on('close', handleClose);
    socket.on('error', (error) => {
      logger.debug('[DeepSeek] Steer bridge socket error', error);
    });
  }

  private rejectPendingAcks(reason: string): void {
    for (const [requestId, pending] of this.pendingAcks.entries()) {
      clearTimeout(pending.timer);
      this.pendingAcks.delete(requestId);
      this.inFlightSteers.delete(pending.pendingId);
      pending.resolve({ accepted: false, reason });
    }
  }

  private resolvePendingCompactions(error: string): void {
    for (const pending of [...this.pendingCompactions.values()]) {
      pending.resolve({ status: 'error', error });
    }
  }

  private hasPendingManualCompaction(sessionId: string): boolean {
    for (const entry of this.pendingCompactions.values()) {
      if (!sessionId || entry.sessionId === sessionId) return true;
    }
    return false;
  }

  private rememberSeenId(set: Set<string>, id: string): boolean {
    if (set.has(id)) return false;
    set.add(id);
    while (set.size > MAX_SEEN_COMPACTION_IDS) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
    return true;
  }
}
