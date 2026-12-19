import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';

export interface ComputerProcessRequest {
  program: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  stdin?: string;
  spawnOptions?: SpawnOptions;
}

export interface ComputerProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export type ComputerProcessRunner = (
  request: ComputerProcessRequest,
) => Promise<ComputerProcessResult>;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export const defaultComputerProcessRunner: ComputerProcessRunner = async (
  request,
) => {
  const timeoutMs = Math.max(1, request.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutput = Math.max(1024, request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);

  return await new Promise<ComputerProcessResult>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(request.program, [...request.args], {
        cwd: request.cwd,
        env: request.env ?? process.env,
        stdio: [request.stdin !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...request.spawnOptions,
      });
    } catch (error) {
      reject(error);
      return;
    }

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let forceKillTimer: NodeJS.Timeout | null = null;

    const finish = (result: ComputerProcessResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      resolve(result);
    };

    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      reject(error);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Already exited.
      }
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Already exited.
          }
        }
      }, 1_000);
      forceKillTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < maxOutput) {
        stdout += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stdout.length > maxOutput) {
          stdout = stdout.slice(0, maxOutput);
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < maxOutput) {
        stderr += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        if (stderr.length > maxOutput) {
          stderr = stderr.slice(0, maxOutput);
        }
      }
    });
    child.once('error', (error) => fail(error));
    child.once('close', (code, signal) => {
      finish({ code, signal, timedOut, stdout, stderr });
    });

    if (request.stdin !== undefined) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(request.stdin);
    }
  });
};

/** Always returns `{error}` style spawn failure string instead of throwing. */
export function describeProcessFailure(program: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `Failed to run \`${program}\`: ${message}`;
}
