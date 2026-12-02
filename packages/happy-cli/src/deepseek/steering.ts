/**
 * Steering bridge for DeepSeek Harness (`dsh --profile acp`).
 *
 * `@deepseek-ai/dsh-acp` rejects concurrent `session/prompt` requests with
 * `a prompt is already in flight for this session`, even though the underlying
 * `@deepseek-ai/dsh-agent` runtime natively implements `agent.steer(message)` and
 * emits `agent/inbox/claimed` / `agent/inbox/discarded` lifecycle events.
 *
 * Because `dsh --profile acp` supports `--patch` Cordis plugin overlays, Happy
 * mounts a minimal local Cordis plugin inside the `dsh` process that connects back
 * over a loopback TCP socket authenticated with a per-process random token.
 * If a future `dsh` release changes its internal Cordis APIs, the plugin silently
 * declines to connect and Happy simply keeps `canSteer` disabled without impacting
 * normal DeepSeek sessions.
 */

import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import net, { type AddressInfo, type Server, type Socket } from 'node:net';
import { logger } from '@/ui/logger';

export const DEEPSEEK_STEER_PORT_ENV = 'HAPPY_DSH_STEER_PORT';
export const DEEPSEEK_STEER_TOKEN_ENV = 'HAPPY_DSH_STEER_TOKEN';

export interface DeepSeekSteerBridgeConfig {
  port: number;
  token: string;
}

export interface DeepSeekSteerAck {
  accepted: boolean;
  reason?: string;
}

type PendingAck = {
  resolve: (ack: DeepSeekSteerAck) => void;
  timer: NodeJS.Timeout;
  pendingId: string;
};

type PluginMessage =
  | { type: 'hello'; token?: string }
  | { type: 'steer_ack'; requestId?: string; accepted?: boolean; reason?: string }
  | { type: 'steer_result'; pendingId?: string; outcome?: 'read' | 'dropped' };

const STEER_ACK_TIMEOUT_MS = 5_000;

/**
 * Renders the self-contained ESM Cordis plugin injected into `dsh --profile acp`
 * via `--patch`. Uses only Node built-ins and never writes to stdout (which is
 * owned exclusively by ACP JSON-RPC).
 */
export function renderDeepSeekSteerPluginSource(): string {
  return `import net from 'node:net';
import { randomUUID } from 'node:crypto';

export const name = 'happy-steer-bridge';
export const inject = ['agents'];

export function apply(ctx) {
  try {
    const port = Number(process.env.${DEEPSEEK_STEER_PORT_ENV});
    const token = process.env.${DEEPSEEK_STEER_TOKEN_ENV};
    if (!Number.isInteger(port) || port <= 0 || !token) return;
    if (!ctx || !ctx.agents || typeof ctx.agents.get !== 'function') return;

    const tracked = new Map();
    const socket = net.createConnection({ host: '127.0.0.1', port });
    socket.unref?.();

    const send = (payload) => {
      try {
        if (!socket.destroyed && socket.writable) {
          socket.write(JSON.stringify(payload) + '\\n');
        }
      } catch {
        // Ignore transport errors during teardown.
      }
    };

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
    }

    let buffer = '';
    socket.on('connect', () => {
      send({ type: 'hello', token });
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

    socket.on('error', () => {
      // Never crash dsh if Happy closes the bridge socket.
    });

    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        tracked.clear();
        try {
          socket.destroy();
        } catch {
          // Ignore close errors.
        }
      }, 'happy-steer-bridge.socket');
    }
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
 * Loopback TCP bridge hosted by Happy CLI to forward `pending-steer` requests
 * to the Cordis plugin running inside `dsh --profile acp`.
 */
export class DeepSeekSteerBridge {
  readonly port: number;
  readonly token: string;

  private readonly server: Server;
  private socket: Socket | null = null;
  private ready = false;
  private closed = false;
  private readonly pendingAcks = new Map<string, PendingAck>();
  private readonly inFlightSteers = new Set<string>();

  private constructor(
    server: Server,
    port: number,
    token: string,
    private readonly opts: {
      onReady?: () => void;
      onDisconnect?: () => void;
      onResult: (pendingId: string, outcome: 'read' | 'dropped') => void;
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
    return { port: this.port, token: this.token };
  }

  isReady(): boolean {
    return this.ready && !this.closed && this.socket !== null && !this.socket.destroyed;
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
    this.rejectPendingAcks('closed');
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
            logger.debug('[DeepSeek] Steer bridge plugin connected');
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
        }
      }
    });

    const handleClose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      this.rejectPendingAcks('disconnected');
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
}
