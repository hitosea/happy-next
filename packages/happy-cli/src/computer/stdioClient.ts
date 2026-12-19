import { spawn, type ChildProcess } from 'node:child_process';
import { ComputerError, errorMessage } from './errors';
import type { NativeRequestEnvelope } from './nativeBridge';

export interface StdioProcessSpec {
  program: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface StdioJsonLineClientOptions {
  /** Resolves the command to spawn (may await helper binary compilation). */
  resolveProcess: () => Promise<StdioProcessSpec> | StdioProcessSpec;
  requestTimeoutMs?: number;
  idleTimeoutMs?: number;
  /** Maximum buffered stdout characters before treating the helper as desynchronized. */
  maxResponseChars?: number;
  spawnFn?: typeof spawn;
  now?: () => number;
  onDiagnostic?: (message: string) => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_RESPONSE_CHARS = 20 * 1024 * 1024;
const MAX_STDERR_CHARS = 8_192;

/**
 * Persistent NDJSON client for helpers speaking the `-Serve` / `--serve` line
 * protocol over stdin/stdout. Restarts on crash/disconnect, enforces request
 * timeouts, and tears down the child after an idle period.
 */
export class StdioJsonLineClient {
  private readonly options: StdioJsonLineClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly maxResponseChars: number;
  private readonly spawnFn: typeof spawn;
  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private pending = new Map<number, PendingCall>();
  private stdoutBuffer = '';
  private stderrTail = '';
  private idleTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private generation = 0;

  constructor(options: StdioJsonLineClientOptions) {
    this.options = options;
    this.requestTimeoutMs = Math.max(1_000, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    this.idleTimeoutMs = Math.max(0, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.maxResponseChars = Math.max(1_024, options.maxResponseChars ?? DEFAULT_MAX_RESPONSE_CHARS);
    this.spawnFn = options.spawnFn ?? spawn;
  }

  async request(envelope: NativeRequestEnvelope): Promise<unknown> {
    if (this.disposed) {
      throw new ComputerError('provider_unavailable', 'desktop helper client has been disposed');
    }
    await this.ensureStarted();
    this.clearIdleTimer();
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      throw new ComputerError('provider_unavailable', 'desktop helper process is not running');
    }
    const id = envelope.id;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        this.restart(
          new ComputerError('action_timeout', `desktop helper request "${envelope.method}" timed out`),
        );
        reject(
          new ComputerError('action_timeout', `desktop helper request "${envelope.method}" timed out`),
        );
      }, this.requestTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.stdin?.write(`${JSON.stringify(envelope)}\n`, (error) => {
          if (!error) return;
          const pending = this.pending.get(id);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pending.delete(id);
          const wrapped = new ComputerError(
            'provider_unavailable',
            `Failed to write to desktop helper: ${errorMessage(error)}`,
          );
          this.restart(wrapped);
          pending.reject(wrapped);
        });
      } catch (error) {
        const pending = this.pending.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(id);
        }
        const wrapped = new ComputerError(
          'provider_unavailable',
          `Failed to write to desktop helper: ${errorMessage(error)}`,
        );
        this.restart(wrapped);
        reject(wrapped);
      }
    });
  }

  async ensureStarted(): Promise<void> {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      return;
    }
    if (this.startPromise) return await this.startPromise;
    const promise = this.startProcess().finally(() => {
      if (this.startPromise === promise) this.startPromise = null;
    });
    this.startPromise = promise;
    return await promise;
  }

  private async startProcess(): Promise<void> {
    const spec = await this.options.resolveProcess();
    if (this.disposed) {
      throw new ComputerError('provider_unavailable', 'desktop helper client has been disposed');
    }
    const gen = ++this.generation;
    let child: ChildProcess;
    try {
      child = this.spawnFn(spec.program, [...spec.args], {
        cwd: spec.cwd,
        env: spec.env ?? process.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      throw new ComputerError(
        'provider_unavailable',
        `Failed to spawn desktop helper \`${spec.program}\`: ${errorMessage(error)}`,
      );
    }
    this.child = child;
    this.stdoutBuffer = '';
    this.stderrTail = '';
    child.stdin?.on('error', () => {});
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.generation !== gen) return;
      this.handleStdout(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.generation !== gen) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      this.stderrTail = `${this.stderrTail}${text}`.slice(-MAX_STDERR_CHARS);
      this.options.onDiagnostic?.(text);
    });
    child.once('error', (error) => {
      if (this.generation !== gen) return;
      this.handleGone(
        new ComputerError(
          'provider_unavailable',
          `desktop helper process error: ${errorMessage(error)}`,
        ),
      );
    });
    child.once('close', (code, signal) => {
      if (this.generation !== gen) return;
      const detail = this.stderrTail.trim();
      this.handleGone(
        new ComputerError(
          'provider_unavailable',
          `desktop helper exited (${signal ? `signal ${signal}` : `code ${String(code)}`})${detail ? `: ${detail}` : ''}`,
        ),
      );
    });
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    if (this.stdoutBuffer.length > this.maxResponseChars) {
      this.stdoutBuffer = '';
      const error = new ComputerError(
        'accessibility_error',
        'desktop helper response exceeded the maximum buffer size',
      );
      this.restart(error);
      return;
    }
    for (;;) {
      const newline = this.stdoutBuffer.indexOf('\n');
      if (newline === -1) break;
      const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) {
        this.handleLine(line);
      }
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Ignore console noise / partial logs; responses correlate by id.
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    const record = parsed as Record<string, unknown>;
    if (record.ready === true && record.requestId === undefined && record.id === undefined) {
      return;
    }
    const idCandidate = record.requestId ?? record.id;
    let pendingId: number | undefined;
    let pending: PendingCall | undefined;
    if (typeof idCandidate === 'number') {
      pending = this.pending.get(idCandidate);
      pendingId = idCandidate;
    } else if (this.pending.size === 1) {
      const entry = this.pending.entries().next().value as [number, PendingCall] | undefined;
      if (entry) {
        pendingId = entry[0];
        pending = entry[1];
      }
    }
    if (!pending || pendingId === undefined) return;
    clearTimeout(pending.timer);
    this.pending.delete(pendingId);
    pending.resolve(record);
    if (this.pending.size === 0) {
      this.scheduleIdleCleanup();
    }
  }

  private handleGone(error: ComputerError): void {
    this.generation++;
    const child = this.child;
    this.child = null;
    this.clearIdleTimer();
    this.rejectPending(error);
    if (child) {
      this.terminateChild(child);
    }
  }

  private restart(error: ComputerError): void {
    this.generation++;
    const child = this.child;
    this.child = null;
    this.clearIdleTimer();
    this.rejectPending(error);
    if (child) {
      this.terminateChild(child);
    }
  }

  private rejectPending(error: ComputerError): void {
    const pending = Array.from(this.pending.values());
    this.pending.clear();
    for (const call of pending) {
      clearTimeout(call.timer);
      call.reject(error);
    }
  }

  private scheduleIdleCleanup(): void {
    this.clearIdleTimer();
    if (this.idleTimeoutMs <= 0 || this.disposed) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) {
        this.restart(new ComputerError('provider_unavailable', 'desktop helper idle timeout'));
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private terminateChild(child: ChildProcess): void {
    try {
      child.stdin?.end();
    } catch {
      // Ignore.
    }
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      const killer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
        }
      }, 1_000);
      killer.unref?.();
      child.once('exit', () => clearTimeout(killer));
    }
  }

  isRunning(): boolean {
    return Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null);
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdleTimer();
    this.generation++;
    const child = this.child;
    this.child = null;
    this.rejectPending(new ComputerError('provider_unavailable', 'desktop helper client stopped'));
    if (child) {
      this.terminateChild(child);
    }
  }
}
