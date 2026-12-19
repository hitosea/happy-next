/**
 * HTTP client helpers for daemon communication
 * Used by CLI commands to interact with running daemon
 */

import { logger } from '@/ui/logger';
import { clearDaemonState, readDaemonState } from '@/persistence';
import { Metadata } from '@/api/types';
import { projectPath } from '@/projectPath';
import { readFileSync } from 'fs';
import { join } from 'path';
import { configuration } from '@/configuration';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { delay } from '@/utils/time';
import { dropSessionEnv } from './sessionEnv';
import {
  EmulatorControlResponseSchema,
  type EmulatorControlRequest,
  type EmulatorControlResponse,
  ComputerControlRequestSchema,
  ComputerControlResponseSchema,
  type ComputerControlRequest,
  type ComputerControlResponse,
} from 'happy-wire';

function daemonAuthHeaders(localToken?: string): Record<string, string> {
  return localToken ? { 'x-happy-local-token': localToken } : {};
}

async function daemonPost(path: string, body?: any): Promise<{ error?: string } | any> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    const errorMessage = 'No daemon running, no state file found';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    process.kill(state.pid, 0);
  } catch (error) {
    const errorMessage = 'Daemon is not running, file is stale';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    const timeout = process.env.HAPPY_DAEMON_HTTP_TIMEOUT ? parseInt(process.env.HAPPY_DAEMON_HTTP_TIMEOUT) : 10_000;
    const response = await fetch(`http://127.0.0.1:${state.httpPort}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...daemonAuthHeaders(state.localToken) },
      body: JSON.stringify(body || {}),
      // Mostly increased for stress test
      signal: AbortSignal.timeout(timeout)
    });
    
    if (!response.ok) {
      const errorMessage = `Request failed: ${path}, HTTP ${response.status}`;
      logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
      return {
        error: errorMessage
      };
    }
    
    return await response.json();
  } catch (error) {
    const errorMessage = `Request failed: ${path}, ${error instanceof Error ? error.message : 'Unknown error'}`;
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    }
  }
}

export async function notifyDaemonSessionStarted(
  sessionId: string,
  metadata: Metadata
): Promise<{ error?: string } | any> {
  return await daemonPost('/session-started', {
    sessionId,
    metadata
  });
}

export async function notifyDaemonScheduledRunActivity(
  runId: string,
  dispatchToken: string
): Promise<{ status?: 'ok'; refreshed?: boolean; error?: string }> {
  return await daemonPost('/scheduled-run-activity', {
    runId,
    dispatchToken
  });
}

export async function notifyDaemonScheduledRunSettled(
  runId: string,
  dispatchToken: string
): Promise<{ status?: 'ok'; cleared?: boolean; error?: string }> {
  return await daemonPost('/scheduled-run-settled', {
    runId,
    dispatchToken
  });
}

export async function listDaemonSessions(): Promise<any[]> {
  const result = await daemonPost('/list');
  return result.children || [];
}

export async function stopDaemonSession(sessionId: string): Promise<boolean> {
  const result = await daemonPost('/stop-session', { sessionId });
  return result.success || false;
}

export async function spawnDaemonSession(directory: string, sessionId?: string): Promise<any> {
  const result = await daemonPost('/spawn-session', { directory, sessionId });
  return result;
}

export async function stopDaemonHttp(): Promise<void> {
  await daemonPost('/stop');
}

function defaultEmulatorHttpTimeoutMs(request: EmulatorControlRequest): number {
  const envTimeout = process.env.HAPPY_DAEMON_EMULATOR_TIMEOUT
    ? Number.parseInt(process.env.HAPPY_DAEMON_EMULATOR_TIMEOUT, 10)
    : Number.NaN;
  if (Number.isFinite(envTimeout) && envTimeout > 0) {
    return envTimeout;
  }
  switch (request.action) {
    case 'attach':
    case 'start':
      return Math.max(180_000, (request.params.waitForReadyMs ?? 120_000) + 30_000);
    case 'exec':
      return Math.max(45_000, (request.params.timeoutMs ?? 30_000) + 15_000);
    case 'app':
    case 'shutdown':
    case 'screenshot':
    case 'logs':
      return 60_000;
    default:
      return 30_000;
  }
}

export async function callDaemonEmulatorControl(
  request: EmulatorControlRequest,
  options?: { timeoutMs?: number; machine?: string },
): Promise<EmulatorControlResponse> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    return {
      ok: false,
      code: 'unavailable',
      error: 'Happy daemon is not running. Start it with `happy daemon start`.',
    };
  }

  try {
    process.kill(state.pid, 0);
  } catch {
    return {
      ok: false,
      code: 'unavailable',
      error: 'Happy daemon is not running (stale state file). Start it with `happy daemon start`.',
    };
  }

  const timeoutMs = options?.timeoutMs ?? defaultEmulatorHttpTimeoutMs(request);
  const machine = options?.machine?.trim();
  const payload = machine
    ? {
        ...request,
        machine,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      }
    : request;
  try {
    const response = await fetch(`http://127.0.0.1:${state.httpPort}/emulator/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...daemonAuthHeaders(state.localToken) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawBody = await response.text();
    if (rawBody) {
      try {
        const parsed = EmulatorControlResponseSchema.safeParse(JSON.parse(rawBody));
        if (parsed.success) {
          return parsed.data;
        }
      } catch {
        // Fall through to generic HTTP error handling
      }
    }

    if (!response.ok) {
      return {
        ok: false,
        code: response.status === 404 ? 'unavailable' : 'command_failed',
        error:
          response.status === 404
            ? 'Running Happy daemon does not support emulator control. Restart it with `happy daemon restart`.'
            : `Daemon emulator request failed with HTTP ${response.status}${rawBody ? `: ${rawBody}` : ''}`,
      };
    }

    return {
      ok: false,
      code: 'internal_error',
      error: 'Received invalid response from Happy daemon emulator endpoint.',
    };
  } catch (error) {
    const isTimeout = error instanceof Error && error.name === 'TimeoutError';
    return {
      ok: false,
      code: isTimeout ? 'timeout' : 'unavailable',
      error: isTimeout
        ? `Emulator request "${request.action}" timed out after ${timeoutMs}ms.`
        : `Failed to reach Happy daemon: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * The version check is still quite naive.
 * For instance we are not handling the case where we upgraded happy,
 * the daemon is still running, and it recieves a new message to spawn a new session.
 * This is a tough case - we need to somehow figure out to restart ourselves,
 * yet still handle the original request.
 * 
 * Options:
 * 1. Periodically check during the health checks whether our version is the same as CLIs version. If not - restart.
 * 2. Wait for a command from the machine session, or any other signal to
 * check for version & restart.
 *   a. Handle the request first
 *   b. Let the request fail, restart and rely on the client retrying the request
 * 
 * I like option 1 a little better.
 * Maybe we can ... wait for it ... have another daemon to make sure 
 * our daemon is always alive and running the latest version.
 * 
 * That seems like an overkill and yet another process to manage - lets not do this :D
 * 
 * TODO: This function should return a state object with
 * clear state - if it is running / or errored out or something else.
 * Not just a boolean.
 * 
 * We can destructure the response on the caller for richer output.
 * For instance when running `happy daemon status` we can show more information.
 */
export async function checkIfDaemonRunningAndCleanupStaleState(): Promise<boolean> {
  const state = await readDaemonState();
  if (!state) {
    return false;
  }

  // Check if the daemon is running
  try {
    process.kill(state.pid, 0);
    return true;
  } catch {
    logger.debug('[DAEMON RUN] Daemon PID not running, cleaning up state');
    await cleanupDaemonState();
    return false;
  }
}

/**
 * Check if the running daemon version matches the current CLI version.
 * This should work from both the daemon itself & a new CLI process.
 * Works via the daemon.state.json file.
 * 
 * @returns true if versions match, false if versions differ or no daemon running
 */
export async function isDaemonRunningCurrentlyInstalledHappyVersion(): Promise<boolean> {
  logger.debug('[DAEMON CONTROL] Checking if daemon is running same version');
  const runningDaemon = await checkIfDaemonRunningAndCleanupStaleState();
  if (!runningDaemon) {
    logger.debug('[DAEMON CONTROL] No daemon running, returning false');
    return false;
  }

  const state = await readDaemonState();
  if (!state) {
    logger.debug('[DAEMON CONTROL] No daemon state found, returning false');
    return false;
  }
  
  try {
    // Read package.json on demand from disk - so we are guaranteed to get the latest version
    const packageJsonPath = join(projectPath(), 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
    const currentCliVersion = packageJson.version;
    
    logger.debug(`[DAEMON CONTROL] Current CLI version: ${currentCliVersion}, Daemon started with version: ${state.startedWithCliVersion}`);
    return currentCliVersion === state.startedWithCliVersion;
    
    // PREVIOUS IMPLEMENTATION - Keeping this commented in case we need it
    // It's unclear how the upgrade of npm packages works and whether
    // we will get a new path or not when happy-next-cli is upgraded globally.
    // If reading package.json doesn't work correctly after npm upgrades,
    // we can revert to spawning a process (but should add timeout and cleanup!)
    /*
    const { spawnHappyCLI } = await import('@/utils/spawnHappyCLI');
    const happyProcess = spawnHappyCLI(['--version'], { stdio: 'pipe' });
    let version: string | null = null;
    happyProcess.stdout?.on('data', (data) => {
      version = data.toString().trim();
    });
    await new Promise(resolve => happyProcess.stdout?.on('close', resolve));
    logger.debug(`[DAEMON CONTROL] Current CLI version: ${version}, Daemon started with version: ${state.startedWithCliVersion}`);
    return version === state.startedWithCliVersion;
    */
  } catch (error) {
    logger.debug('[DAEMON CONTROL] Error checking daemon version', error);
    return false;
  }
}

export async function cleanupDaemonState(): Promise<void> {
  try {
    await clearDaemonState();
    logger.debug('[DAEMON RUN] Daemon state file removed');
  } catch (error) {
    logger.debug('[DAEMON RUN] Error cleaning up daemon metadata', error);
  }
}

export async function stopDaemon() {
  try {
    const state = await readDaemonState();
    if (!state) {
      logger.debug('No daemon state found');
      return;
    }

    logger.debug(`Stopping daemon with PID ${state.pid}`);

    // Try HTTP graceful stop
    try {
      await stopDaemonHttp();

      // Wait for daemon to die
      await waitForProcessDeath(state.pid, 2000);
      logger.debug('Daemon stopped gracefully via HTTP');
      return;
    } catch (error) {
      logger.debug('HTTP stop failed, will force kill', error);
    }

    // Force kill
    try {
      process.kill(state.pid, 'SIGKILL');
      logger.debug('Force killed daemon');
    } catch (error) {
      logger.debug('Daemon already dead');
    }
  } catch (error) {
    logger.debug('Error stopping daemon', error);
  }
}

/**
 * Spawn a detached daemon process. `daemon start-sync` is idempotent:
 * a same-version daemon keeps running, an old-version daemon gets killed
 * and taken over, and no daemon means a fresh start. Requires prior login —
 * a detached daemon has no terminal to complete interactive auth.
 */
export function startDaemonDetached(): void {
  const env = { ...process.env };
  dropSessionEnv(env);
  const child = spawnHappyCLI(['daemon', 'start-sync'], {
    detached: true,
    stdio: 'ignore',
    env,
  });
  child.unref();
}

/**
 * Spawn a detached daemon and poll until a daemon running `expectedVersion`
 * is confirmed alive, or ~10s timeout. The version is passed explicitly
 * (instead of reading package.json from our own install dir) so that
 * `happy update` can verify the handover to the freshly installed version
 * regardless of package manager install layout.
 */
export async function startDaemonDetachedAndAwaitReady(expectedVersion: string): Promise<boolean> {
  startDaemonDetached();
  for (let i = 0; i < 100; i++) {
    const running = await checkIfDaemonRunningAndCleanupStaleState();
    const state = await readDaemonState();
    if (running && state?.startedWithCliVersion === expectedVersion) {
      return true;
    }
    await delay(100);
  }
  return false;
}

async function waitForProcessDeath(pid: number, timeout: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch {
      return; // Process is dead
    }
  }
  throw new Error('Process did not die within timeout');
}

function defaultComputerHttpTimeoutMs(request: ComputerControlRequest): number {
  const envTimeout = process.env.HAPPY_DAEMON_COMPUTER_TIMEOUT
    ? Number.parseInt(process.env.HAPPY_DAEMON_COMPUTER_TIMEOUT, 10)
    : Number.NaN;
  if (Number.isFinite(envTimeout) && envTimeout > 0) {
    return envTimeout;
  }
  switch (request.action) {
    case 'wait':
      return Math.min((request.params.timeoutMs ?? 10_000) + 5_000, 130_000);
    case 'screenshot':
      return 60_000;
    case 'doctor':
    case 'list-apps':
    case 'capabilities':
      return 30_000;
    default:
      return 30_000;
  }
}

export async function callDaemonComputerControl(
  request: ComputerControlRequest,
  options?: { timeoutMs?: number; machine?: string },
): Promise<ComputerControlResponse> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    return {
      ok: false,
      code: 'provider_unavailable',
      error: 'Happy daemon is not running. Start it with `happy daemon start`.',
    };
  }

  try {
    process.kill(state.pid, 0);
  } catch {
    return {
      ok: false,
      code: 'provider_unavailable',
      error: 'Happy daemon is not running (stale state file). Start it with `happy daemon start`.',
    };
  }

  const timeoutMs = options?.timeoutMs ?? defaultComputerHttpTimeoutMs(request);
  const machine = options?.machine?.trim();
  const payload = machine
    ? {
        ...request,
        machine,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      }
    : request;
  try {
    const response = await fetch(`http://127.0.0.1:${state.httpPort}/computer/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...daemonAuthHeaders(state.localToken) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawBody = await response.text();
    if (rawBody) {
      try {
        const parsed = ComputerControlResponseSchema.safeParse(JSON.parse(rawBody));
        if (parsed.success) {
          return parsed.data;
        }
      } catch {
        // Fall through to generic HTTP error handling
      }
    }

    if (!response.ok) {
      return {
        ok: false,
        code: response.status === 404 ? 'provider_unavailable' : 'internal_error',
        error:
          response.status === 404
            ? 'Running Happy daemon does not support computer control. Restart it with `happy daemon restart`.'
            : `Daemon computer request failed with HTTP ${response.status}${rawBody ? `: ${rawBody}` : ''}`,
      };
    }

    return {
      ok: false,
      code: 'internal_error',
      error: 'Received invalid response from Happy daemon computer endpoint.',
    };
  } catch (error) {
    const isTimeout =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    return {
      ok: false,
      code: isTimeout ? 'action_timeout' : 'provider_unavailable',
      error: isTimeout
        ? `Computer request "${request.action}" timed out after ${timeoutMs}ms.`
        : `Failed to reach Happy daemon: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
