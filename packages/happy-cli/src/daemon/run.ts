import fs from 'fs/promises';
import os from 'os';
import * as tmp from 'tmp';

import { ApiClient } from '@/api/api';
import { ApiMachineClient } from '@/api/apiMachine';
import {
  deleteHibernatedSessionSnapshot,
  isHibernatedOrReplacedChildExit,
  pruneStaleHibernatedSnapshots,
  readHibernatedSessionSnapshot,
  WAKE_EFFORT_ENV,
  WAKE_ENCRYPTION_KEY_ENV,
  WAKE_IN_PLACE_ENV,
  WAKE_MODEL_MODE_ENV,
  WAKE_SESSION_TAG_ENV,
} from '@/daemon/hibernatedSessions';
import { restoreCodexSession } from '@/daemon/executeSessionArchive';
import { findCodexSessionFile } from '@/codex/utils/codexSessionReader';
import { TrackedSession } from './types';
import { getUnexpandedSessionAuthVariables } from './sessionAuth';
import { QODER_BUILD_ENV, QODER_RESUME_SESSION_ID_ENV } from '@/qoder/constants';
import { ANTIGRAVITY_RESUME_SESSION_ID_ENV } from '@/antigravity/constants';
import { DEEPSEEK_RESUME_SESSION_ID_ENV } from '@/deepseek/constants';
import { MachineMetadata, DaemonState, Metadata } from '@/api/types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { logger } from '@/ui/logger';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import { startCaffeinate, stopCaffeinate } from '@/utils/caffeinate';
import packageJson from '../../package.json';
import { getEnvironmentInfo } from '@/ui/doctor';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { startCliUpdater } from './cliUpdater';
import { startAgentCliUpdater } from './agentCliUpdater';
import { createAutoUpdateCoordinator } from './autoUpdateCoordinator';
import { getCliRuntimeFeatureFlags } from '@/api/accountFeatureFlags';
import { isDebug } from '@/utils/env';
import { writeDaemonState, DaemonLocallyPersistedState, readDaemonState, acquireDaemonLock, releaseDaemonLock, readSettings } from '@/persistence';

import { cleanupDaemonState, isDaemonRunningCurrentlyInstalledHappyVersion, stopDaemon } from './controlClient';
import { startDaemonControlServer } from './controlServer';
import { startLocalTerminalServer } from '@/modules/terminal/localTerminalServer';
import {
  TerminalWebRtcServer,
  isTerminalWebRtcDisabled,
} from '@/modules/terminal/terminalWebRtcServer';
import { randomBytes } from 'crypto';
import { readFileSync } from 'fs';
import { execSync, exec } from 'child_process';
import { join } from 'path';
import { projectPath } from '@/projectPath';
import { getTmuxUtilities, isTmuxAvailable, parseTmuxSessionIdentifier, formatTmuxSessionIdentifier } from '@/utils/tmux';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';
import type { OrchestratorCancelPayload } from '@/orchestrator/common';
import { createOrchestratorEnvelopeOpener, type OrchestratorEnvelopeOpener } from '@/orchestrator/seal';
import { createOrchestratorShellExecutor, reportWithRetry } from './orchestratorShell';
import { createOrchestratorTransferExecutor } from './orchestratorTransfer';
import { createScheduledTaskEnvelopeOpener } from '@/scheduledTasks/seal';
import { createScheduledTaskExecutor } from './scheduledTaskExecutor';
import { dropSessionEnv } from './sessionEnv';
import { syncBuiltinCommands } from '@/commands/builtinCommands';
import { syncOrchestratorAssets } from '@/orchestrator/skillSync';
import { UsageSyncer } from '@/usage/syncer';
import { APPEND_SYSTEM_PROMPT_ENV } from '@/agent/acp/sessionInstructions';
import type {
  EmulatorDirectStreamEndpoint,
  ComputerDirectStreamEndpoint,
  ComputerStreamDemand,
  ComputerStreamInputEvent,
  ComputerRtcDaemonSignal,
} from 'happy-wire';
import { EmulatorManager } from '@/emulator/manager';
import { EmulatorStreamBridge } from '@/emulator/streamBridge';
import {
  EmulatorDirectStreamServer,
  EmulatorStreamDemandCoordinator,
  isEmulatorDirectStreamDisabled,
} from '@/emulator/directStreamServer';
import {
  EmulatorWebRtcStreamServer,
  isEmulatorWebRtcStreamDisabled,
} from '@/emulator/webrtcStreamServer';
import type { ComputerManager } from '@/computer/manager';
import type { ComputerStreamBridge } from '@/computer/streamBridge';
import type {
  ComputerDirectStreamServer,
  ComputerStreamDemandCoordinator,
} from '@/computer/directStreamServer';
import type { ComputerWebRtcStreamServer } from '@/computer/webrtcStreamServer';

const ORCHESTRATOR_RECONCILE_DEADLINE_MS = 5 * 60_000;

type ComputerModules = {
  ComputerManager: typeof import('@/computer/manager').ComputerManager;
  ComputerStreamBridge: typeof import('@/computer/streamBridge').ComputerStreamBridge;
  ComputerDirectStreamServer: typeof import('@/computer/directStreamServer').ComputerDirectStreamServer;
  ComputerStreamDemandCoordinator: typeof import('@/computer/directStreamServer').ComputerStreamDemandCoordinator;
  isComputerDirectStreamDisabled: typeof import('@/computer/directStreamServer').isComputerDirectStreamDisabled;
  ComputerWebRtcStreamServer: typeof import('@/computer/webrtcStreamServer').ComputerWebRtcStreamServer;
  isComputerWebRtcStreamDisabled: typeof import('@/computer/webrtcStreamServer').isComputerWebRtcStreamDisabled;
};

import { initialMachineMetadata } from './machineMetadata';
export { initialMachineMetadata };

export async function startDaemon(): Promise<void> {
  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let requestShutdown: (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => void;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      logger.debug(`[DAEMON RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      setTimeout(async () => {
        logger.debug('[DAEMON RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      }, 1_000);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[DAEMON RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[DAEMON RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  process.on('uncaughtException', (error) => {
    logger.debug('[DAEMON RUN] FATAL: Uncaught exception', error);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[DAEMON RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[DAEMON RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[DAEMON RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[DAEMON RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[DAEMON RUN] Starting daemon process...');
  // Everything the daemon spawns inherits its environment, which must not carry the session it was started from
  dropSessionEnv(process.env);
  logger.debugLargeJson('[DAEMON RUN] Environment', getEnvironmentInfo());

  // Check if already running
  // Check if running daemon version matches current CLI version
  const runningDaemonVersionMatches = await isDaemonRunningCurrentlyInstalledHappyVersion();
  if (!runningDaemonVersionMatches) {
    logger.debug('[DAEMON RUN] Daemon version mismatch detected, restarting daemon with current CLI version');
    await stopDaemon();
  } else {
    logger.debug('[DAEMON RUN] Daemon version matches, keeping existing daemon');
    console.log('Daemon already running with matching version');
    process.exit(0);
  }

  // Acquire exclusive lock (proves daemon is running)
  const daemonLockHandle = await acquireDaemonLock(5, 200);
  if (!daemonLockHandle) {
    logger.debug('[DAEMON RUN] Daemon lock file already held, another daemon is running');
    process.exit(0);
  }

  // At this point we should be safe to startup the daemon:
  // 1. Not have a stale daemon state
  // 2. Should not have another daemon process running

  try {
    // Refresh synced built-in/orchestrator skills and clean up legacy command files before
    // any pre-session capability discovery runs.
    syncBuiltinCommands();
    syncOrchestratorAssets();

    // Start caffeinate
    const caffeinateStarted = startCaffeinate();
    if (caffeinateStarted) {
      logger.debug('[DAEMON RUN] Sleep prevention enabled');
    }

    // Ensure auth and machine registration BEFORE anything else
    const { credentials, machineId } = await authAndSetupMachineIfNeeded();
    logger.debug('[DAEMON RUN] Auth and machine setup complete');
    let api!: ApiClient;
    let opener!: OrchestratorEnvelopeOpener;
    let shellExecutor: ReturnType<typeof createOrchestratorShellExecutor> | null = null;
    let transferExecutor: ReturnType<typeof createOrchestratorTransferExecutor> | null = null;
    // Every execution this daemon starts starts after this, on the same clock: the server fails
    // the ones that started before and that this daemon is not running
    const daemonStartedAt = new Date().toISOString();

    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, TrackedSession>();

    // Session spawning awaiter system
    const pidToAwaiter = new Map<number, (session: TrackedSession) => void>();

    // Helper functions
    const getCurrentChildren = () => Array.from(pidToTrackedSession.values());

    const handleOrchestratorCancel = async (payload: OrchestratorCancelPayload): Promise<{ accepted: boolean; notFound?: boolean }> => {
      return shellExecutor?.cancel(payload) ?? transferExecutor?.cancel(payload) ?? { accepted: true, notFound: true };
    };

    // Handle webhook from happy session reporting itself
    const onHappySessionWebhook = (sessionId: string, sessionMetadata: Metadata) => {
      logger.debugLargeJson(`[DAEMON RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[DAEMON RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return;
      }

      logger.debug(`[DAEMON RUN] Session webhook: ${sessionId}, PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}`);
      logger.debug(`[DAEMON RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);

      // Check if we already have this PID (daemon-spawned)
      const existingSession = pidToTrackedSession.get(pid);

      if (existingSession && existingSession.startedBy === 'daemon') {
        // Update daemon-spawned session with reported data
        existingSession.happySessionId = sessionId;
        existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
        logger.debug(`[DAEMON RUN] Updated daemon-spawned session ${sessionId} with metadata`);

        // Resolve any awaiter for this PID
        const awaiter = pidToAwaiter.get(pid);
        if (awaiter) {
          pidToAwaiter.delete(pid);
          awaiter(existingSession);
          logger.debug(`[DAEMON RUN] Resolved session awaiter for PID ${pid}`);
        }
      } else if (!existingSession) {
        // New session started externally
        const trackedSession: TrackedSession = {
          startedBy: 'happy directly - likely by user from terminal',
          happySessionId: sessionId,
          happySessionMetadataFromLocalWebhook: sessionMetadata,
          pid
        };
        pidToTrackedSession.set(pid, trackedSession);
        logger.debug(`[DAEMON RUN] Registered externally-started session ${sessionId}`);
      }
    };

    // Spawn a new session (sessionId reserved for future --resume functionality)
    const spawnSession = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[DAEMON RUN] Spawning session', options);

      const { directory, sessionId, resumeSessionId, sessionTitle, skipForkSession, machineId, approvedNewDirectoryCreation = true } = options;
      const isClaudeAgent = !options.agent || options.agent === 'claude';
      let directoryCreated = false;

      try {
        await fs.access(directory);
        logger.debug(`[DAEMON RUN] Directory exists: ${directory}`);
      } catch (error) {
        logger.debug(`[DAEMON RUN] Directory doesn't exist, creating: ${directory}`);

        // Check if directory creation is approved
        if (!approvedNewDirectoryCreation) {
          logger.debug(`[DAEMON RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory
          };
        }

        try {
          await fs.mkdir(directory, { recursive: true });
          logger.debug(`[DAEMON RUN] Successfully created directory: ${directory}`);
          directoryCreated = true;
        } catch (mkdirError: any) {
          let errorMessage = `Unable to create directory at '${directory}'. `;

          // Provide more helpful error messages based on the error code
          if (mkdirError.code === 'EACCES') {
            errorMessage += `Permission denied. You don't have write access to create a folder at this location. Try using a different path or check your permissions.`;
          } else if (mkdirError.code === 'ENOTDIR') {
            errorMessage += `A file already exists at this path or in the parent path. Cannot create a directory here. Please choose a different location.`;
          } else if (mkdirError.code === 'ENOSPC') {
            errorMessage += `No space left on device. Your disk is full. Please free up some space and try again.`;
          } else if (mkdirError.code === 'EROFS') {
            errorMessage += `The file system is read-only. Cannot create directories here. Please choose a writable location.`;
          } else {
            errorMessage += `System error: ${mkdirError.message || mkdirError}. Please verify the path is valid and you have the necessary permissions.`;
          }

          logger.debug(`[DAEMON RUN] Directory creation failed: ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }
      }

      try {

        // Build environment variables with explicit precedence layers:
        // Layer 1 (base): Authentication tokens - protected, cannot be overridden
        // Layer 2 (middle): Additional environment variables sent by the app (e.g. a GitHub token)
        // Layer 3 (top): Auth tokens again to ensure they're never overridden

        // Layer 1: Resolve authentication token if provided
        const authEnv: Record<string, string> = {};
        if (options.token) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = tmp.dirSync();

            // Write the token to the temporary directory
            fs.writeFile(join(codexHomeDir.name, 'auth.json'), options.token);

            // Set the environment variable for Codex
            authEnv.CODEX_HOME = codexHomeDir.name;
          } else { // Assuming claude
            authEnv.CLAUDE_CODE_OAUTH_TOKEN = options.token;
          }
        }

        // Final merge: app vars first, then auth (auth takes precedence to protect authentication)
        let extraEnv = { ...options.environmentVariables, ...authEnv };
        const wakingInPlace = extraEnv[WAKE_IN_PLACE_ENV] === '1';
        if (resumeSessionId && isClaudeAgent) {
          if (!wakingInPlace) {
            extraEnv.HAPPY_CLAUDE_BACKFILL = '1';
            extraEnv.HAPPY_CLAUDE_BACKFILL_MAX_USER_MESSAGES = '20';
          }
          extraEnv.HAPPY_CLAUDE_RESUME_SESSION_ID = resumeSessionId;
          if (skipForkSession || wakingInPlace) {
            extraEnv.HAPPY_CLAUDE_SKIP_FORK_SESSION = '1';
          }
        }
        if (resumeSessionId && options.agent === 'gemini') {
          extraEnv.HAPPY_GEMINI_RESUME_SESSION_ID = resumeSessionId;
          if (!wakingInPlace) {
            extraEnv.HAPPY_GEMINI_BACKFILL = '1';
          }
        }
        if (resumeSessionId && options.agent === 'qoder') {
          extraEnv[QODER_RESUME_SESSION_ID_ENV] = resumeSessionId;
        }
        if (resumeSessionId && options.agent === 'antigravity') {
          extraEnv[ANTIGRAVITY_RESUME_SESSION_ID_ENV] = resumeSessionId;
        }
        if (resumeSessionId && options.agent === 'deepseek') {
          extraEnv[DEEPSEEK_RESUME_SESSION_ID_ENV] = resumeSessionId;
        }
        // Qoder or Qoder CN, as picked in the app; without it the session starts the build found first
        const qoderBuild = options.agent === 'qoder' ? options.qoderBuild : undefined;
        if (qoderBuild) {
          extraEnv[QODER_BUILD_ENV] = qoderBuild;
        }
        if (resumeSessionId && options.agent === 'codex') {
          extraEnv.HAPPY_CODEX_RESUME_FILE = resumeSessionId;
          if (!wakingInPlace) {
            extraEnv.HAPPY_CODEX_BACKFILL = '1';
          }
        }
        // Session title - passed to all agents (Claude, Codex, Gemini, ACP)
        if (sessionTitle) {
          extraEnv.HAPPY_SESSION_TITLE = sessionTitle;
          // Explicit titles supplied for fresh sessions (subsessions, scheduled tasks, Issue/PR/Review,
          // peer create --title) are pinned so first-turn auto-naming does not drift them away.
          if (!resumeSessionId) {
            extraEnv.HAPPY_SESSION_TITLE_PINNED = '1';
          }
        }
        // The session this one was copied or resumed from, which its backfill names at its top
        if (options.forkedFrom?.sessionId) {
          extraEnv.HAPPY_FORKED_FROM_SESSION_ID = options.forkedFrom.sessionId;
        }
        if (options.forkedFrom?.title) {
          extraEnv.HAPPY_FORKED_FROM_TITLE = options.forkedFrom.title;
        }
        if (options.forkedFrom?.contextWindowSize) {
          extraEnv.HAPPY_FORKED_FROM_CONTEXT_WINDOW_SIZE = String(options.forkedFrom.contextWindowSize);
        }
        // Worktree metadata - passed to agent process so initial metadata includes it
        if (options.worktreeBasePath) {
          extraEnv.HAPPY_WORKTREE_BASE_PATH = options.worktreeBasePath;
        }
        if (options.worktreeBranchName) {
          extraEnv.HAPPY_WORKTREE_BRANCH_NAME = options.worktreeBranchName;
        }
        // Multi-repo workspace metadata
        if (options.workspaceRepos && options.workspaceRepos.length > 0) {
          extraEnv.HAPPY_WORKSPACE_REPOS = JSON.stringify(options.workspaceRepos);
        }
        if (options.workspacePath) {
          extraEnv.HAPPY_WORKSPACE_PATH = options.workspacePath;
        }
        // Extra MCP servers (e.g., DooTask MCP) - serialized as JSON env var
        if (options.mcpServers && options.mcpServers.length > 0) {
          extraEnv.HAPPY_EXTRA_MCP_SERVERS = JSON.stringify(options.mcpServers);
        }
        logger.debug(`[DAEMON RUN] Final environment variable keys (before expansion) (${Object.keys(extraEnv).length}): ${Object.keys(extraEnv).join(', ')}`);

        // Expand ${VAR} references from daemon's process.env
        // This ensures variable substitution works in both tmux and non-tmux modes
        // Example: ANTHROPIC_AUTH_TOKEN="${Z_AI_AUTH_TOKEN}" → ANTHROPIC_AUTH_TOKEN="sk-real-key"
        extraEnv = expandEnvironmentVariables(extraEnv, process.env);
        logger.debug(`[DAEMON RUN] After variable expansion: ${Object.keys(extraEnv).join(', ')}`);
        // ACP agents start their CLI before the first message arrives; with the app's appendSystemPrompt
        // they start it with the right native system prompt instead of restarting on that message.
        // Set after expansion: it is prompt text, so a `${...}` in it must stay as written.
        if (options.appendSystemPrompt && (options.agent === 'antigravity' || options.agent === 'qoder' || options.agent === 'deepseek')) {
          extraEnv[APPEND_SYSTEM_PROMPT_ENV] = options.appendSystemPrompt;
        }

        // Every session gets a clean base environment; extraEnv re-adds what this session owns.
        const spawnBaseEnv = { ...process.env };
        dropSessionEnv(spawnBaseEnv);

        // Validate only the credentials relevant to this agent, after expansion.
        // Gemini validates in its backend after resolving cloud/local login tokens.
        const unexpandedAuthVars = getUnexpandedSessionAuthVariables(extraEnv, options.agent);

        if (unexpandedAuthVars.length > 0) {
          // Extract the specific missing variable names from unexpanded references
          const missingVarDetails = unexpandedAuthVars.map(authVar => {
            const value = extraEnv[authVar];
            const unresolvedMatch = value?.match(/\$\{([A-Z_][A-Z0-9_]*)(:-[^}]*)?\}/);
            const missingVar = unresolvedMatch ? unresolvedMatch[1] : 'unknown';
            return `${authVar} references \${${missingVar}} which is not defined`;
          });

          const errorMessage = `Authentication will fail - environment variables not found in daemon: ${missingVarDetails.join('; ')}. ` +
            `Ensure these variables are set in the daemon's environment (not just your shell) before starting sessions.`;
          logger.warn(`[DAEMON RUN] ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }

        // Execute setup scripts before spawning AI agent
        if (options.repoScripts && options.repoScripts.length > 0) {
          const sequentialScripts = options.repoScripts.filter(s => s.setupScript && !s.parallelSetup);
          const parallelScripts = options.repoScripts.filter(s => s.setupScript && s.parallelSetup);

          // Run sequential setup scripts first
          for (const script of sequentialScripts) {
            logger.info(`[DAEMON] Running setup script for ${script.repoDisplayName}...`);
            try {
              execSync(script.setupScript!, { cwd: script.worktreePath, stdio: 'pipe', timeout: 300000 });
              logger.info(`[DAEMON] Setup script completed for ${script.repoDisplayName}`);
            } catch (err: any) {
              logger.warn(`[DAEMON] Setup script failed for ${script.repoDisplayName}: ${err.message}`);
            }
          }

          // Start parallel setup scripts (fire and forget)
          for (const script of parallelScripts) {
            logger.info(`[DAEMON] Running parallel setup for ${script.repoDisplayName}...`);
            const child = exec(script.setupScript!, { cwd: script.worktreePath });
            child.on('exit', (code: number | null) => {
              if (code === 0) {
                logger.info(`[DAEMON] Parallel setup completed for ${script.repoDisplayName}`);
              } else {
                logger.warn(`[DAEMON] Parallel setup failed for ${script.repoDisplayName} (exit code ${code})`);
              }
            });
          }

          // TODO: devServerScript execution — requires long-running process management
          // (start after setup, track child process, kill on session exit/archive).
          // Currently the field is defined in types and UI but not executed.
        }

        // Check if tmux is available and should be used
        const tmuxAvailable = await isTmuxAvailable();
        let useTmux = tmuxAvailable;

        // Get tmux session name from the spawn environment variables
        // Empty string means "use current/most recent session" (tmux default behavior)
        let tmuxSessionName: string | undefined = extraEnv.TMUX_SESSION_NAME;

        // If tmux is not available or session name is explicitly undefined, fall back to regular spawning
        // Note: Empty string is valid (means use current/most recent tmux session)
        if (!tmuxAvailable || tmuxSessionName === undefined) {
          useTmux = false;
          if (tmuxSessionName !== undefined) {
            logger.debug(`[DAEMON RUN] tmux session name specified but tmux not available, falling back to regular spawning`);
          }
        }

        if (useTmux && tmuxSessionName !== undefined) {
          // Try to spawn in tmux session
          const sessionDesc = tmuxSessionName || 'current/most recent session';
          logger.debug(`[DAEMON RUN] Attempting to spawn session in tmux: ${sessionDesc}`);

          const tmux = getTmuxUtilities(tmuxSessionName);

          // Construct command for the CLI
          const cliPath = join(projectPath(), 'dist', 'index.mjs');
          // Determine agent command - support claude, codex, gemini, antigravity and qoder
          const agent = options.agent ?? 'claude';
          const forkFlag = skipForkSession ? '' : ' --fork-session';
          const resumeArgs = resumeSessionId && isClaudeAgent ? ` --resume ${resumeSessionId}${forkFlag}` : '';
          const fullCommand = `node --no-warnings --no-deprecation ${cliPath} ${agent} --happy-starting-mode remote --started-by daemon${resumeArgs}`;

          // Spawn in tmux with environment variables
          // IMPORTANT: Pass complete environment (process.env + extraEnv) because:
          // 1. tmux sessions need daemon's expanded auth variables (e.g., ANTHROPIC_AUTH_TOKEN)
          // 2. Regular spawn uses env: { ...process.env, ...extraEnv }
          // 3. tmux needs explicit environment via -e flags to ensure all variables are available
          const windowName = `happy-${Date.now()}-${agent}`;
          const tmuxEnv: Record<string, string> = {};

          // Add all daemon environment variables (filtering out undefined)
          for (const [key, value] of Object.entries(spawnBaseEnv)) {
            if (value !== undefined) {
              tmuxEnv[key] = value;
            }
          }

          // Add extra environment variables (these should already be filtered)
          Object.assign(tmuxEnv, extraEnv);

          const tmuxResult = await tmux.spawnInTmux([fullCommand], {
            sessionName: tmuxSessionName,
            windowName: windowName,
            cwd: directory
          }, tmuxEnv);  // Pass complete environment for tmux session

          if (tmuxResult.success) {
            logger.debug(`[DAEMON RUN] Successfully spawned in tmux session: ${tmuxResult.sessionId}, PID: ${tmuxResult.pid}`);

            // Validate we got a PID from tmux
            if (!tmuxResult.pid) {
              throw new Error('Tmux window created but no PID returned');
            }

            // Create a tracked session for tmux windows - now we have the real PID!
            const trackedSession: TrackedSession = {
              startedBy: 'daemon',
              pid: tmuxResult.pid, // Real PID from tmux -P flag
              tmuxSessionId: tmuxResult.sessionId,
              directoryCreated,
              message: directoryCreated
                ? `The path '${directory}' did not exist. We created a new folder and spawned a new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
                : `Spawned new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`,
              repoScripts: options.repoScripts
            };

            // Add to tracking map so webhook can find it later
            pidToTrackedSession.set(tmuxResult.pid, trackedSession);

            // Wait for webhook to populate session with happySessionId (exact same as regular flow)
            logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${tmuxResult.pid} (tmux)`);

            return new Promise((resolve) => {
              // Set timeout for webhook (same as regular flow)
              const timeout = setTimeout(() => {
                pidToAwaiter.delete(tmuxResult.pid!);
                logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${tmuxResult.pid} (tmux)`);
                resolve({
                  type: 'error',
                  errorMessage: `Session webhook timeout for PID ${tmuxResult.pid} (tmux)`
                });
              }, 15_000); // Same timeout as regular sessions

              // Register awaiter for tmux session (exact same as regular flow)
              pidToAwaiter.set(tmuxResult.pid!, (completedSession) => {
                clearTimeout(timeout);
                logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook (tmux)`);
                resolve({
                  type: 'success',
                  sessionId: completedSession.happySessionId!
                });
              });
            });
          } else {
            logger.debug(`[DAEMON RUN] Failed to spawn in tmux: ${tmuxResult.error}, falling back to regular spawning`);
            useTmux = false;
          }
        }

        // Regular process spawning (fallback or if tmux not available)
        if (!useTmux) {
          logger.debug(`[DAEMON RUN] Using regular process spawning`);

          // Construct arguments for the CLI - support claude, codex, and gemini
          let agentCommand: string;
          switch (options.agent) {
            case 'claude':
            case undefined:
              agentCommand = 'claude';
              break;
            case 'codex':
              agentCommand = 'codex';
              break;
            case 'gemini':
              agentCommand = 'gemini';
              break;
            case 'qoder':
              agentCommand = 'qoder';
              break;
            case 'antigravity':
              agentCommand = 'antigravity';
              break;
            case 'deepseek':
              agentCommand = 'deepseek';
              break;
            default:
              return {
                type: 'error',
                errorMessage: `Unsupported agent type: '${options.agent}'. Please update your CLI to the latest version.`
              };
          }
          const args = [
            agentCommand,
            '--happy-starting-mode', 'remote',
            '--started-by', 'daemon'
          ];
          if (resumeSessionId && isClaudeAgent) {
            args.push('--resume', resumeSessionId);
            if (!skipForkSession) {
              args.push('--fork-session');
            }
          }

          // TODO: In future, sessionId could be used with --resume to continue existing sessions
          // For now, we ignore it - each spawn creates a new session
          const happyProcess = spawnHappyCLI(args, {
            cwd: directory,
            detached: true,  // Sessions stay alive when daemon stops
            stdio: ['ignore', 'pipe', 'pipe'],  // Capture stdout/stderr for debugging
            env: {
              ...spawnBaseEnv,
              ...extraEnv
            }
          });

          // Log output for debugging
          if (isDebug()) {
            happyProcess.stdout?.on('data', (data) => {
              logger.debug(`[DAEMON RUN] Child stdout: ${data.toString()}`);
            });
            happyProcess.stderr?.on('data', (data) => {
              logger.debug(`[DAEMON RUN] Child stderr: ${data.toString()}`);
            });
          }

          if (!happyProcess.pid) {
            logger.debug('[DAEMON RUN] Failed to spawn process - no PID returned');
            return {
              type: 'error',
              errorMessage: 'Failed to spawn Happy process - no PID returned'
            };
          }

          logger.debug(`[DAEMON RUN] Spawned process with PID ${happyProcess.pid}`);

          const trackedSession: TrackedSession = {
            startedBy: 'daemon',
            pid: happyProcess.pid,
            childProcess: happyProcess,
            directoryCreated,
            message: directoryCreated ? `The path '${directory}' did not exist. We created a new folder and spawned a new session there.` : undefined,
            repoScripts: options.repoScripts
          };

          pidToTrackedSession.set(happyProcess.pid, trackedSession);

          happyProcess.on('exit', (code, signal) => {
            logger.debug(`[DAEMON RUN] Child PID ${happyProcess.pid} exited with code ${code}, signal ${signal}`);
            if (happyProcess.pid) {
              onChildExited(happyProcess.pid);
            }
          });

          happyProcess.on('error', (error) => {
            logger.debug(`[DAEMON RUN] Child process error:`, error);
            if (happyProcess.pid) {
              onChildExited(happyProcess.pid);
            }
          });

          // Wait for webhook to populate session with happySessionId
          logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${happyProcess.pid}`);

          return new Promise((resolve) => {
            // Set timeout for webhook
            const timeout = setTimeout(() => {
              pidToAwaiter.delete(happyProcess.pid!);
              logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${happyProcess.pid}`);
              resolve({
                type: 'error',
                errorMessage: `Session webhook timeout for PID ${happyProcess.pid}`
              });
              // 15 second timeout - I have seen timeouts on 10 seconds
              // even though session was still created successfully in ~2 more seconds
            }, 15_000);

            // Register awaiter
            pidToAwaiter.set(happyProcess.pid!, (completedSession) => {
              clearTimeout(timeout);
              logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
              resolve({
                type: 'success',
                sessionId: completedSession.happySessionId!
              });
            });
          });
        }

        // This should never be reached, but TypeScript requires a return statement
        return {
          type: 'error',
          errorMessage: 'Unexpected error in session spawning'
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[DAEMON RUN] Failed to spawn session:', error);
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`
        };
      }
    };

    let scheduledTaskExecutor: ReturnType<typeof createScheduledTaskExecutor> | null = null;

    // Stop a session by sessionId or PID fallback
    const stopSession = (sessionId: string): boolean => {
      logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);

      // Try to find by sessionId first
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (session.happySessionId === sessionId ||
          (sessionId.startsWith('PID-') && pid === parseInt(sessionId.replace('PID-', '')))) {

          if (session.happySessionId) {
            scheduledTaskExecutor?.onSessionExited(session.happySessionId);
          }

          if (session.startedBy === 'daemon' && session.childProcess) {
            try {
              session.childProcess.kill('SIGTERM');
              logger.debug(`[DAEMON RUN] Sent SIGTERM to daemon-spawned session ${sessionId}`);
            } catch (error) {
              logger.debug(`[DAEMON RUN] Failed to kill session ${sessionId}:`, error);
            }
          } else {
            // For externally started sessions, try to kill by PID
            try {
              process.kill(pid, 'SIGTERM');
              logger.debug(`[DAEMON RUN] Sent SIGTERM to external session PID ${pid}`);
            } catch (error) {
              logger.debug(`[DAEMON RUN] Failed to kill external session PID ${pid}:`, error);
            }
          }

          pidToTrackedSession.delete(pid);
          logger.debug(`[DAEMON RUN] Removed session ${sessionId} from tracking`);
          return true;
        }
      }

      if (!sessionId.startsWith('PID-') && readHibernatedSessionSnapshot(sessionId)) {
        deleteHibernatedSessionSnapshot(sessionId);
        logger.debug(`[DAEMON RUN] Removed hibernated snapshot for stopped session ${sessionId}`);
        return true;
      }

      logger.debug(`[DAEMON RUN] Session ${sessionId} not found`);
      return false;
    };

    // Run cleanup scripts for a tracked session if its worktrees have changes
    const runCleanupScripts = (session: TrackedSession) => {
      if (!session.repoScripts || session.repoScripts.length === 0) return;

      for (const script of session.repoScripts) {
        if (!script.cleanupScript) continue;
        try {
          const status = execSync('git status --porcelain', {
            cwd: script.worktreePath, encoding: 'utf-8', timeout: 10000
          });
          if (status.trim()) {
            logger.info(`[DAEMON] Running cleanup script for ${script.repoDisplayName}...`);
            execSync(script.cleanupScript, {
              cwd: script.worktreePath, stdio: 'pipe', timeout: 300000
            });
            logger.info(`[DAEMON] Cleanup script completed for ${script.repoDisplayName}`);
          } else {
            logger.debug(`[DAEMON] No changes in ${script.repoDisplayName}, skipping cleanup`);
          }
        } catch (err: any) {
          logger.warn(`[DAEMON] Cleanup script failed for ${script.repoDisplayName}: ${err.message}`);
        }
      }
    };

    // Handle child process exit
    const onChildExited = (pid: number) => {
      logger.debug(`[DAEMON RUN] Removing exited process PID ${pid} from tracking`);
      const session = pidToTrackedSession.get(pid);
      if (session) {
        if (isHibernatedOrReplacedChildExit(pid, session.happySessionId, pidToTrackedSession.values())) {
          logger.debug(
            `[DAEMON RUN] Process PID ${pid} (session ${session.happySessionId}) exited into hibernation or in-place restart; skipping cleanup scripts`,
          );
        } else {
          if (session.happySessionId) {
            scheduledTaskExecutor?.onSessionExited(session.happySessionId);
          }
          runCleanupScripts(session);
        }
      }
      pidToTrackedSession.delete(pid);
    };

    // Lazily initialize mobile emulator manager & live stream bridge on first emulator request
    let emulatorManager: EmulatorManager | null = null;
    let emulatorStreamBridge: EmulatorStreamBridge | null = null;
    let emulatorDirectStreamServer: EmulatorDirectStreamServer | null = null;
    let emulatorWebRtcStreamServer: EmulatorWebRtcStreamServer | null = null;
    let emulatorDirectStreamToken: string | null = null;
    let apiMachine: ApiMachineClient | null = null;
    let machineClientForComputer: ApiMachineClient | null = null;

    // Desktop computer control/streaming modules are loaded lazily on demand so a
    // headless Linux daemon never imports macOS/Windows provider code at startup.
    let computerManager: ComputerManager | null = null;
    let computerStreamBridge: ComputerStreamBridge | null = null;
    let computerDirectStreamServer: ComputerDirectStreamServer | null = null;
    let computerWebRtcStreamServer: ComputerWebRtcStreamServer | null = null;
    let computerDemandCoordinator: ComputerStreamDemandCoordinator | null = null;
    let computerDirectStreamToken = randomBytes(32).toString('hex');
    let computerModules: ComputerModules | null = null;
    let computerModulesPromise: Promise<ComputerModules> | null = null;
    let computerDirectServerStartPromise: Promise<void> | null = null;
    let computerRelayDemandQueue: Promise<void> = Promise.resolve();

    const getDirectStreamEndpoint = (): EmulatorDirectStreamEndpoint | undefined => {
      const wsEndpoint = emulatorDirectStreamServer?.getEndpoint();
      const webrtcEnabled = Boolean(emulatorWebRtcStreamServer?.isEnabled());
      const advertisedIceServers = webrtcEnabled
        ? emulatorWebRtcStreamServer
            ?.getIceServers()
            .filter((entry) => Boolean(entry.urls))
            .map((entry) => ({
              urls: entry.urls,
              ...(entry.username ? { username: entry.username } : {}),
              ...(entry.credential ? { credential: entry.credential } : {}),
            }))
        : undefined;
      if (wsEndpoint) {
        return webrtcEnabled
          ? {
              ...wsEndpoint,
              webrtc: true,
              ...(advertisedIceServers && advertisedIceServers.length > 0
                ? { iceServers: advertisedIceServers }
                : {}),
            }
          : wsEndpoint;
      }
      if (webrtcEnabled && emulatorDirectStreamToken) {
        return {
          urls: [],
          token: emulatorDirectStreamToken,
          version: 1,
          webrtc: true,
          ...(advertisedIceServers && advertisedIceServers.length > 0
            ? { iceServers: advertisedIceServers }
            : {}),
        };
      }
      return undefined;
    };
    const getEmulatorManager = (): EmulatorManager => {
      emulatorManager ??= new EmulatorManager({
        machineId,
        getDirectStreamEndpoint,
      });
      return emulatorManager;
    };
    const handleEmulatorControl = (request: unknown) =>
      getEmulatorManager().handleControlRequest(request);

    const loadComputerModules = async (): Promise<ComputerModules> => {
      if (computerModules) {
        return computerModules;
      }
      if (!computerModulesPromise) {
        computerModulesPromise = Promise.all([
          import('@/computer/manager'),
          import('@/computer/streamBridge'),
          import('@/computer/directStreamServer'),
          import('@/computer/webrtcStreamServer'),
        ])
          .then(([managerMod, bridgeMod, directMod, webrtcMod]) => {
            const modules: ComputerModules = {
              ComputerManager: managerMod.ComputerManager,
              ComputerStreamBridge: bridgeMod.ComputerStreamBridge,
              ComputerDirectStreamServer: directMod.ComputerDirectStreamServer,
              ComputerStreamDemandCoordinator: directMod.ComputerStreamDemandCoordinator,
              isComputerDirectStreamDisabled: directMod.isComputerDirectStreamDisabled,
              ComputerWebRtcStreamServer: webrtcMod.ComputerWebRtcStreamServer,
              isComputerWebRtcStreamDisabled: webrtcMod.isComputerWebRtcStreamDisabled,
            };
            computerModules = modules;
            return modules;
          })
          .finally(() => {
            computerModulesPromise = null;
          });
      }
      return await computerModulesPromise;
    };

    const getComputerDirectStreamEndpoint = (): ComputerDirectStreamEndpoint | undefined => {
      if (!computerDirectStreamServer && !computerDirectServerStartPromise) {
        void startComputerDirectStreamServer().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to start computer direct stream server lazily', error);
        });
      }
      const wsEndpoint = computerDirectStreamServer?.getEndpoint();
      const webrtcEnabled = Boolean(computerWebRtcStreamServer?.isEnabled());
      const advertisedIceServers = webrtcEnabled
        ? computerWebRtcStreamServer
            ?.getIceServers()
            .filter((entry) => Boolean(entry.urls))
            .map((entry) => ({
              urls: entry.urls,
              ...(entry.username ? { username: entry.username } : {}),
              ...(entry.credential ? { credential: entry.credential } : {}),
            }))
        : undefined;
      if (wsEndpoint) {
        return webrtcEnabled
          ? {
              ...wsEndpoint,
              webrtc: true,
              ...(advertisedIceServers && advertisedIceServers.length > 0
                ? { iceServers: advertisedIceServers }
                : {}),
            }
          : wsEndpoint;
      }
      if (webrtcEnabled && computerDirectStreamToken) {
        return {
          urls: [],
          token: computerDirectStreamToken,
          version: 1,
          webrtc: true,
          ...(advertisedIceServers && advertisedIceServers.length > 0
            ? { iceServers: advertisedIceServers }
            : {}),
        };
      }
      return undefined;
    };

    const getComputerStreamBridge = (): ComputerStreamBridge => {
      if (computerStreamBridge) {
        return computerStreamBridge;
      }
      if (!computerModules || !computerManager || !computerDemandCoordinator) {
        throw new Error('Computer runtime has not been initialized');
      }
      computerStreamBridge = new computerModules.ComputerStreamBridge({
        manager: computerManager,
        sendPacket: (outbound) => {
          if (!machineClientForComputer || !computerDemandCoordinator) {
            return;
          }
          const counts = computerDemandCoordinator.getCounts(outbound.targetKey);
          const hasDirectTransport = Boolean(
            computerDirectStreamServer || computerWebRtcStreamServer,
          );
          machineClientForComputer.sendComputerPacket(outbound, {
            sendToRelay: counts.relayCount > 0,
            onEncryptedFrame:
              counts.directCount > 0 && hasDirectTransport
                ? (relayedFrame) => {
                    computerDirectStreamServer?.broadcastFrame(relayedFrame);
                    computerWebRtcStreamServer?.broadcastFrame(relayedFrame);
                  }
                : undefined,
          });
        },
        isBackpressured: (targetKey) => {
          if (!machineClientForComputer || !computerDemandCoordinator) {
            return false;
          }
          const hasRelay = targetKey
            ? computerDemandCoordinator.getRelayCount(targetKey) > 0
            : computerDemandCoordinator.hasAnyRelayDemand();
          return hasRelay && machineClientForComputer.isComputerStreamBackpressured();
        },
        onError: (context, error) => {
          logger.debug(`[DAEMON RUN] Computer stream error (${context})`, error);
        },
      });
      return computerStreamBridge;
    };

    const reportMergedComputerDirectDemand = (
      targetKey: string,
      requestKeyFrame: boolean,
      target?: Parameters<ComputerStreamDemandCoordinator['updateDirectDemand']>[3],
      quality?: Parameters<ComputerStreamDemandCoordinator['updateDirectDemand']>[4],
    ): void => {
      if (!computerDemandCoordinator) {
        return;
      }
      const wsCount = computerDirectStreamServer?.getDirectSubscriberCount(targetKey) ?? 0;
      const webrtcCount = computerWebRtcStreamServer?.getSubscriberCount(targetKey) ?? 0;
      computerDemandCoordinator.updateDirectDemand(
        targetKey,
        wsCount + webrtcCount,
        requestKeyFrame,
        target,
        quality,
      );
    };

    const ensureComputerRuntime = async (): Promise<void> => {
      if (computerManager && computerModules && computerDemandCoordinator) {
        return;
      }
      const modules = await loadComputerModules();
      if (computerManager && computerDemandCoordinator) {
        computerModules = modules;
        return;
      }
      computerModules = modules;
      computerDemandCoordinator = new modules.ComputerStreamDemandCoordinator({
        onMergedDemand: (demand) => {
          if (demand.viewerCount === 0 && !computerStreamBridge) {
            return;
          }
          getComputerStreamBridge().handleDemand(demand);
        },
      });
      computerManager = new modules.ComputerManager({
        machineId,
        getDirectStreamEndpoint: getComputerDirectStreamEndpoint,
      });
      if (!modules.isComputerWebRtcStreamDisabled()) {
        computerWebRtcStreamServer = new modules.ComputerWebRtcStreamServer({
          expectedToken: computerDirectStreamToken,
          onDirectDemandChange: (targetKey, _count, requestKeyFrame, target, quality) => {
            reportMergedComputerDirectDemand(targetKey, requestKeyFrame, target, quality);
          },
          onEncryptedInput: ({ targetKey, payload }) => {
            machineClientForComputer?.handleComputerInput({ targetKey, payload });
          },
          onSendSignal: (envelope) => {
            machineClientForComputer?.sendComputerRtcSignal(envelope);
          },
        });
        logger.debug('[DAEMON RUN] Computer WebRTC DataChannel stream server enabled');
      }
    };

    const startComputerDirectStreamServer = async (): Promise<void> => {
      if (computerDirectStreamServer) {
        return;
      }
      if (computerDirectServerStartPromise) {
        return await computerDirectServerStartPromise;
      }
      const task = (async () => {
        await ensureComputerRuntime();
        const modules = computerModules;
        if (!modules || modules.isComputerDirectStreamDisabled()) {
          return;
        }
        if (computerDirectStreamServer) {
          return;
        }
        const directServer = new modules.ComputerDirectStreamServer({
          token: computerDirectStreamToken,
          onDirectDemandChange: (targetKey, _count, requestKeyFrame, target, quality) => {
            reportMergedComputerDirectDemand(targetKey, requestKeyFrame, target, quality);
          },
          onEncryptedInput: ({ targetKey, payload }) => {
            machineClientForComputer?.handleComputerInput({ targetKey, payload });
          },
        });
        computerDirectStreamToken = directServer.getToken();
        try {
          const endpoint = await directServer.start();
          if (endpoint) {
            computerDirectStreamServer = directServer;
            logger.debug(
              `[DAEMON RUN] Computer direct stream server listening (${endpoint.urls.join(', ')})`,
            );
          }
        } catch (error) {
          logger.warn(
            '[DAEMON RUN] Failed to start computer direct stream server; continuing without direct WebSocket',
            error,
          );
        }
      })();
      const wrapped = task.then(
        () => {
          computerDirectServerStartPromise = null;
        },
        (error) => {
          computerDirectServerStartPromise = null;
          throw error;
        },
      );
      computerDirectServerStartPromise = wrapped;
      return await wrapped;
    };

    const handleComputerControl = async (
      request: unknown,
      options?: { source?: 'local' | 'peer' },
    ) => {
      await ensureComputerRuntime();
      await startComputerDirectStreamServer();
      return await computerManager!.handleControlRequest(request, options);
    };

    const handleComputerStreamDemand = async (demand: ComputerStreamDemand): Promise<void> => {
      const run = computerRelayDemandQueue.then(async () => {
        await ensureComputerRuntime();
        if (demand.viewerCount > 0) {
          await startComputerDirectStreamServer();
        }
        computerDemandCoordinator?.updateRelayDemand(demand);
      });
      computerRelayDemandQueue = run.catch((error) => {
        logger.debug('[DAEMON RUN] Failed to handle computer stream demand', error);
      });
      await computerRelayDemandQueue;
    };

    const handleComputerStreamInput = async (
      targetKey: string,
      event: ComputerStreamInputEvent,
    ): Promise<void> => {
      await ensureComputerRuntime();
      await getComputerStreamBridge().handleInput(targetKey, event);
    };

    const handleComputerRtcSignal = async (signal: ComputerRtcDaemonSignal): Promise<void> => {
      await ensureComputerRuntime();
      await computerWebRtcStreamServer?.handleSignal(signal);
    };

    // Start control server
    const localToken = randomBytes(32).toString('base64url');
    const { port: controlPort, server: controlHttpServer, stop: stopControlServer } = await startDaemonControlServer({
      localToken,
      getChildren: getCurrentChildren,
      stopSession,
      spawnSession,
      requestShutdown: () => requestShutdown('happy-cli'),
      onHappySessionWebhook,
      onScheduledRunActivity: (runId, dispatchToken) => scheduledTaskExecutor?.touchRun(runId, dispatchToken) ?? false,
      onScheduledRunSettled: (runId, dispatchToken) => scheduledTaskExecutor?.markSettled(runId, dispatchToken) ?? false,
      onEmulatorControl: handleEmulatorControl,
      onRemoteEmulatorControl: async (targetMachine, request, timeoutMs) => {
        if (!apiMachine) {
          return {
            ok: false,
            code: 'unavailable',
            error: 'Happy daemon is still connecting to the server. Please retry in a moment.',
          };
        }
        return apiMachine.callRemoteEmulatorControl(targetMachine, request, timeoutMs);
      },
      onComputerControl: handleComputerControl,
      onRemoteComputerControl: async (targetMachine, request, timeoutMs) => {
        if (!apiMachine) {
          return {
            ok: false,
            code: 'provider_unavailable',
            error: 'Happy daemon is still connecting to the server. Please retry in a moment.',
          };
        }
        return apiMachine.callRemoteComputerControl(targetMachine, request, timeoutMs);
      },
    });

    // Write initial daemon state (no lock needed for state file)
    const fileState: DaemonLocallyPersistedState = {
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: packageJson.version,
      daemonLogPath: logger.logFilePath,
      localToken
    };
    writeDaemonState(fileState);
    logger.debug('[DAEMON RUN] Daemon state written');

    // Prepare initial daemon state
    const initialDaemonState: DaemonState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now()
    };

    // Create API client
    api = await ApiClient.create(credentials);
    opener = createOrchestratorEnvelopeOpener({ loadKey: () => api.orchestratorKey(), machineId });

    // Shell commands sent from other machines run unless turned off here, and file transfers with them
    const remoteShellDisabled = configuration.disableRemoteShell || (await readSettings()).remoteShellDisabled === true;
    shellExecutor = remoteShellDisabled ? null : createOrchestratorShellExecutor(api, opener);
    transferExecutor = remoteShellDisabled ? null : createOrchestratorTransferExecutor(api, opener);
    logger.debug(`[DAEMON RUN] Remote shell ${remoteShellDisabled ? 'disabled' : 'enabled'}`);

    const scheduledTaskOpener = createScheduledTaskEnvelopeOpener({
      loadKey: () => api.orchestratorKey(),
      machineId,
    });
    scheduledTaskExecutor = createScheduledTaskExecutor({
      opener: scheduledTaskOpener,
      loadKey: () => api.orchestratorKey(),
      spawnSession,
      stopSession,
      reportRun: (opts) => reportWithRetry(`scheduled run ${opts.runId} (${opts.status})`, () => api.reportScheduledTaskRun(opts), Date.now() + 60_000),
      fetchDooTaskProfile: () => api.fetchDooTaskProfile(),
    });

    // Get or create machine
    const machine = await api.getOrCreateMachine({
      machineId,
      metadata: initialMachineMetadata,
      daemonState: initialDaemonState
    });
    logger.debug(`[DAEMON RUN] Machine registered: ${machine.id}`);

    // Create realtime machine session
    const machineClient = new ApiMachineClient(credentials.token, machine);
    apiMachine = machineClient;
    machineClientForComputer = machineClient;

    const emulatorDemandCoordinator = new EmulatorStreamDemandCoordinator({
      onMergedDemand: (demand, counts) => {
        const directOnly = counts.directCount > 0 && counts.relayCount === 0;
        (demand.subscriberCount > 0 ? getEmulatorManager() : emulatorManager)?.setDeviceDirectOnly(
          demand.deviceId,
          directOnly,
        );
        if (demand.subscriberCount === 0 && !emulatorStreamBridge) {
          return;
        }
        getEmulatorStreamBridge().handleDemand(demand);
      },
    });

    const getEmulatorStreamBridge = (): EmulatorStreamBridge => {
      emulatorStreamBridge ??= new EmulatorStreamBridge({
        manager: getEmulatorManager(),
        sendPacket: (outbound) => {
          const counts = emulatorDemandCoordinator.getCounts(outbound.deviceId);
          const hasDirectTransport = Boolean(emulatorDirectStreamServer || emulatorWebRtcStreamServer);
          machineClient.sendEmulatorPacket(outbound, {
            sendToRelay: counts.relayCount > 0,
            onEncryptedFrame:
              counts.directCount > 0 && hasDirectTransport
                ? (relayedFrame) => {
                    emulatorDirectStreamServer?.broadcastFrame(relayedFrame);
                    emulatorWebRtcStreamServer?.broadcastFrame(relayedFrame);
                  }
                : undefined,
          });
        },
        isBackpressured: (deviceId) => {
          const hasRelay = deviceId
            ? emulatorDemandCoordinator.getRelayCount(deviceId) > 0
            : emulatorDemandCoordinator.hasAnyRelayDemand();
          return hasRelay && machineClient.isEmulatorStreamBackpressured();
        },
        onError: (context, error) => {
          logger.debug(`[DAEMON RUN] Emulator stream error (${context})`, error);
        },
      });
      return emulatorStreamBridge;
    };

    const reportMergedDirectDemand = (deviceId: string, requestKeyFrame: boolean): void => {
      const wsCount = emulatorDirectStreamServer?.getDirectSubscriberCount(deviceId) ?? 0;
      const webrtcCount = emulatorWebRtcStreamServer?.getSubscriberCount(deviceId) ?? 0;
      emulatorDemandCoordinator.updateDirectDemand(
        deviceId,
        wsCount + webrtcCount,
        requestKeyFrame,
      );
    };

    if (!isEmulatorDirectStreamDisabled()) {
      const directServer = new EmulatorDirectStreamServer({
        onDirectDemandChange: (deviceId, _wsSubscriberCount, requestKeyFrame) => {
          reportMergedDirectDemand(deviceId, requestKeyFrame);
        },
        onEncryptedInput: ({ deviceId, payload }) => {
          machineClient.handleEmulatorInput({ deviceId, payload });
        },
      });
      emulatorDirectStreamToken = directServer.getToken();
      try {
        const endpoint = await directServer.start();
        if (endpoint) {
          emulatorDirectStreamServer = directServer;
          logger.debug(
            `[DAEMON RUN] Emulator direct stream server listening (${endpoint.urls.join(', ')})`,
          );
        }
      } catch (error) {
        logger.warn(
          '[DAEMON RUN] Failed to start emulator direct stream server; continuing without direct WebSocket',
          error,
        );
      }
    }

    if (!isEmulatorWebRtcStreamDisabled()) {
      emulatorDirectStreamToken ??= randomBytes(32).toString('hex');
      emulatorWebRtcStreamServer = new EmulatorWebRtcStreamServer({
        expectedToken: emulatorDirectStreamToken,
        onDirectDemandChange: (deviceId, _webrtcSubscriberCount, requestKeyFrame) => {
          reportMergedDirectDemand(deviceId, requestKeyFrame);
        },
        onEncryptedInput: ({ deviceId, payload }) => {
          machineClient.handleEmulatorInput({ deviceId, payload });
        },
        onSendSignal: (envelope) => {
          machineClient.sendEmulatorRtcSignal(envelope);
        },
      });
      logger.debug('[DAEMON RUN] Emulator WebRTC DataChannel stream server enabled');
    }

    // Restart on the CLI version now on disk: the new daemon takes over from us.
    // Used by the heartbeat (installs done elsewhere) and right after an install asked for from the app.
    let handingOver = false;
    const handOverToInstalledVersion = async () => {
      if (handingOver) return;
      handingOver = true;
      clearInterval(restartOnStaleVersionAndHeartbeat);

      // Spawn new daemon through the CLI
      // We do not need to clean ourselves up - we will be killed by
      // the CLI start command.
      // 1. It will first check if daemon is running (yes in this case)
      // 2. If the version is stale (it will read daemon.state.json file and check startedWithCliVersion) & compare it to its own version
      // 3. Next it will start a new daemon with the latest version with daemon-sync :D
      // Done!
      try {
        spawnHappyCLI(['daemon', 'start'], {
          detached: true,
          stdio: 'ignore'
        });
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to spawn new daemon, this is quite likely to happen during integration tests as we are cleaning out dist/ directory', error);
      }

      // So we can just hang forever
      logger.debug('[DAEMON RUN] Hanging for a bit - waiting for CLI to kill us because we are running outdated version of the code');
      await new Promise(resolve => setTimeout(resolve, 10_000));
      process.exit(0);
    };

    const getMachineActivity = () => ({
      sessions: pidToTrackedSession.size,
      terminals: machineClient.terminalsLostOnRestart,
      executions: (shellExecutor?.liveExecutionIds().length ?? 0) + (transferExecutor?.liveExecutionIds().length ?? 0),
    });

    let autoUpdateCoordinator: ReturnType<typeof createAutoUpdateCoordinator> | null = null;

    // Check the installed agent CLIs for updates; installs happen on request or when global CLI auto-update is enabled
    const agentCliUpdater = startAgentCliUpdater({
      reportStatus: (agentClis) => {
        autoUpdateCoordinator?.onAgentStatuses(agentClis);
        machineClient.updateDaemonState((state) => ({ ...state, status: state?.status ?? 'offline', agentClis })).catch((error) => {
          logger.debug('[DAEMON RUN] Failed to report agent CLI update status', error);
        });
      },
      onChecked: () => autoUpdateCoordinator?.onChecked(),
    });

    // Check for new CLI releases; installs happen on request or when global CLI auto-update is enabled and the daemon is idle
    const cliUpdater = startCliUpdater({
      getActivity: getMachineActivity,
      reportStatus: (cliUpdate) => {
        autoUpdateCoordinator?.onHappyStatus(cliUpdate);
        machineClient.updateDaemonState((state) => ({ ...state, status: state?.status ?? 'offline', cliUpdate })).catch((error) => {
          logger.debug('[DAEMON RUN] Failed to report CLI update status', error);
        });
      },
      onChecked: () => autoUpdateCoordinator?.onChecked(),
      onInstalled: () => void handOverToInstalledVersion(),
      isAgentUpdateActive: agentCliUpdater.isBusy,
      waitForAgentUpdates: agentCliUpdater.waitUntilIdle,
    });

    autoUpdateCoordinator = createAutoUpdateCoordinator({
      initialEnabled: false,
      currentCliVersion: configuration.currentCliVersion,
      getActivity: getMachineActivity,
      checkAgentClis: agentCliUpdater.check,
      checkHappyCli: cliUpdater.check,
      updateAgentCli: agentCliUpdater.updateNow,
      updateHappyCli: cliUpdater.updateNow,
    });

    const syncAutoUpdateFlag = async (forceRefresh: boolean): Promise<boolean> => {
      try {
        const flags = await getCliRuntimeFeatureFlags(credentials.token, { forceRefresh });
        return autoUpdateCoordinator?.setEnabled(flags.cliAutoUpdateEnabled) ?? false;
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to refresh CLI runtime feature flags', error);
        return false;
      }
    };

    // Scan local agent logs and sync hourly usage buckets to the server
    const usageSyncer = new UsageSyncer({
      machineId: machine.id,
      token: credentials.token,
    });

    let terminalWebRtcServer: TerminalWebRtcServer | null = null;

    const wakingHibernatedSessions = new Map<string, Promise<{ ok: boolean; reason?: string; error?: string }>>();
    const wakeHibernatedSession = async (targetSessionId: string): Promise<{ ok: boolean; reason?: string; error?: string }> => {
      const existingWake = wakingHibernatedSessions.get(targetSessionId);
      if (existingWake) {
        return existingWake;
      }

      // If a wake snapshot exists on disk, the previous process has already handed off to
      // hibernation/in-place-restart and closed its socket (even if its PID is still winding
      // down `live.dispose()` for a few hundred ms). Only short-circuit as "already alive"
      // when NO snapshot exists on disk.
      const pendingSnapshot = readHibernatedSessionSnapshot(targetSessionId);
      if (!pendingSnapshot) {
        for (const tracked of pidToTrackedSession.values()) {
          if (tracked.happySessionId === targetSessionId) {
            try {
              process.kill(tracked.pid, 0);
              return { ok: true };
            } catch {
              // Process is dead
            }
          }
        }
        return { ok: false, reason: 'snapshot_not_found' };
      }

      const wakePromise = (async (): Promise<{ ok: boolean; reason?: string; error?: string }> => {
        const snapshot = pendingSnapshot;

        const cwdExists = await fs.access(snapshot.cwd).then(() => true, () => false);
        if (!cwdExists) {
          return {
            ok: false,
            reason: 'wake_failed',
            error: `Working directory no longer exists: ${snapshot.cwd}`,
          };
        }

        let resumeSessionId = snapshot.nativeSessionId;
        let resolvedCodexHome = snapshot.extraEnv?.CODEX_HOME;
        if (snapshot.agent === 'codex' && resumeSessionId) {
          const rolloutExists = await fs.access(resumeSessionId).then(() => true, () => false);
          if (!rolloutExists) {
            let resolved = findCodexSessionFile(resumeSessionId, resolvedCodexHome) ?? findCodexSessionFile(resumeSessionId);
            if (!resolved) {
              try {
                const restoredHome = await restoreCodexSession(resumeSessionId);
                if (restoredHome) {
                  resolvedCodexHome = restoredHome;
                  resolved = findCodexSessionFile(resumeSessionId, restoredHome) ?? findCodexSessionFile(resumeSessionId);
                }
              } catch (error) {
                logger.debug('[DAEMON] restoreCodexSession failed during wake:', error);
              }
            }
            if (!resolved) {
              return {
                ok: false,
                reason: 'wake_failed',
                error: 'Codex session history is no longer available on this machine.',
              };
            }
            resumeSessionId = resolved;
          }
        }

        const result = await spawnSession({
          directory: snapshot.cwd,
          agent: snapshot.agent,
          qoderBuild: snapshot.qoderBuild,
          machineId: machine.id,
          approvedNewDirectoryCreation: false,
          ...(resumeSessionId ? { resumeSessionId, skipForkSession: true } : {}),
          ...(snapshot.appendSystemPrompt ? { appendSystemPrompt: snapshot.appendSystemPrompt } : {}),
          environmentVariables: {
            ...(snapshot.extraEnv ?? {}),
            ...(resolvedCodexHome ? { CODEX_HOME: resolvedCodexHome } : {}),
            ...(snapshot.permissionMode ? { HAPPY_INITIAL_PERMISSION_MODE: snapshot.permissionMode } : {}),
            ...(snapshot.modelMode ? { [WAKE_MODEL_MODE_ENV]: snapshot.modelMode } : {}),
            ...(snapshot.reasoningEffort ? { [WAKE_EFFORT_ENV]: snapshot.reasoningEffort } : {}),
            [WAKE_SESSION_TAG_ENV]: snapshot.sessionTag,
            [WAKE_IN_PLACE_ENV]: '1',
            ...(snapshot.encryptionKeyBase64 ? { [WAKE_ENCRYPTION_KEY_ENV]: snapshot.encryptionKeyBase64 } : {}),
          },
        });

        if (result.type === 'success') {
          deleteHibernatedSessionSnapshot(targetSessionId);
          logger.debug(`[DAEMON] Woke hibernated session ${targetSessionId} in place (sessionId=${result.sessionId})`);
          return { ok: true };
        }

        return {
          ok: false,
          reason: 'wake_failed',
          error: result.type === 'error' ? result.errorMessage : 'Directory approval required',
        };
      })();

      wakingHibernatedSessions.set(targetSessionId, wakePromise);
      try {
        return await wakePromise;
      } finally {
        if (wakingHibernatedSessions.get(targetSessionId) === wakePromise) {
          wakingHibernatedSessions.delete(targetSessionId);
        }
      }
    };

    machineClient.setWakeHibernatedSessionHandler(wakeHibernatedSession);
    pruneStaleHibernatedSnapshots();

    // Set RPC handlers
    machineClient.setRPCHandlers({
      spawnSession,
      stopSession,
      requestShutdown: () => requestShutdown('happy-app'),
      orchestratorCancel: handleOrchestratorCancel,
      orchestratorShellDispatch: shellExecutor?.dispatch,
      orchestratorTransfer: transferExecutor ?? undefined,
      scheduledTaskDispatch: scheduledTaskExecutor.dispatch,
      scheduledTaskCancel: scheduledTaskExecutor.cancel,
      orchestratorReconcile: () => reportWithRetry('orchestrator reconcile', () => api.reconcileOrchestratorMachine({
        machineId: machine.id,
        liveExecutionIds: [
          ...(shellExecutor?.liveExecutionIds() ?? []),
          ...(transferExecutor?.liveExecutionIds() ?? []),
        ],
        daemonStartedAt,
      }), Date.now() + ORCHESTRATOR_RECONCILE_DEADLINE_MS),
      updateCli: () => cliUpdater.updateNow(),
      checkCliUpdate: async (maxAgeMs) => {
        const [result, agentClis] = await Promise.all([cliUpdater.check(maxAgeMs), agentCliUpdater.check(maxAgeMs)]);
        return { ...result, agentClis };
      },
      cliUpdatePreflight: cliUpdater.preflight,
      updateAgentCli: agentCliUpdater.updateNow,
      syncUsageNow: () => usageSyncer.sync(),
      loadAccountKey: () => api.orchestratorKey(),
      emulatorControl: handleEmulatorControl,
      emulatorStreamDemand: (demand) => emulatorDemandCoordinator.updateRelayDemand(demand),
      emulatorStreamInput: (deviceId, event) => getEmulatorStreamBridge().handleInput(deviceId, event),
      emulatorStreamDisconnect: () => emulatorDemandCoordinator.resetRelayDemand(),
      emulatorRtcSignal: (signal) => emulatorWebRtcStreamServer?.handleSignal(signal),
      computerControl: handleComputerControl,
      computerStreamDemand: (demand) => {
        void handleComputerStreamDemand(demand);
      },
      computerStreamInput: (targetKey, event) => handleComputerStreamInput(targetKey, event),
      computerStreamDisconnect: () => {
        computerDemandCoordinator?.resetRelayDemand();
      },
      computerRtcSignal: (signal) => handleComputerRtcSignal(signal),
      terminalRtcSignal: (signal) => terminalWebRtcServer?.handleSignal(signal),
    });

    // Connect to server
    machineClient.connect();

    // Load global CLI runtime feature flags (e.g. cliAutoUpdateEnabled) on startup
    void syncAutoUpdateFlag(true);

    // Backfill local agent usage logs shortly after startup, then incrementally every 5 minutes
    const usageInitialSyncTimer = setTimeout(() => {
      void usageSyncer.sync().catch((error) => {
        logger.debug('[DAEMON RUN] Initial usage sync failed', error);
      });
    }, 5_000);
    const usageSyncInterval = setInterval(() => {
      void usageSyncer.sync().catch((error) => {
        logger.debug('[DAEMON RUN] Periodic usage sync failed', error);
      });
    }, 5 * 60_000);

    // Terminals for a desktop client on this computer, without the server in between
    const localTerminalServer = startLocalTerminalServer({
      server: controlHttpServer,
      token: fileState.localToken!,
      handleRequest: (method, params) => machineClient.handleLocalRequest(method, params),
      onFrame: (listener) => machineClient.onTerminalFrame(listener),
    });

    // Direct WebRTC DataChannel transport for remote terminal clients (same E2EE RPC & frames)
    if (!isTerminalWebRtcDisabled()) {
      terminalWebRtcServer = new TerminalWebRtcServer({
        handleRequest: (method, params) => machineClient.handleLocalRequest(method, params),
        onFrame: (listener) => machineClient.onTerminalFrame(listener),
        onSendSignal: (envelope) => machineClient.sendTerminalRtcSignal(envelope),
      });
      logger.debug('[DAEMON RUN] Terminal WebRTC DataChannel server enabled');
    }

    // Update machine metadata on server (ensures version is current after daemon restart)
    // Merge with current metadata to preserve fields set by the app (e.g. displayName)
    machineClient.updateMachineMetadata((current) => ({ ...current, ...initialMachineMetadata })).catch((error) => {
      logger.debug('[DAEMON RUN] Failed to update machine metadata', error);
    });

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Check if daemon needs update
    // 3. If outdated, restart with latest version
    // 4. Write heartbeat
    const heartbeatIntervalMsRaw = Number(process.env.HAPPY_DAEMON_HEARTBEAT_INTERVAL);
    const heartbeatIntervalMs = Number.isFinite(heartbeatIntervalMsRaw) && heartbeatIntervalMsRaw > 0
      ? heartbeatIntervalMsRaw
      : 60_000;
    let heartbeatRunning = false
    const restartOnStaleVersionAndHeartbeat = setInterval(async () => {
      if (heartbeatRunning) {
        return;
      }
      heartbeatRunning = true;

      if (isDebug()) {
        logger.debug(`[DAEMON RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // Prune stale sessions (and run cleanup scripts for any that had workspace repos)
      for (const [pid, _] of pidToTrackedSession.entries()) {
        try {
          // Check if process is still alive (signal 0 doesn't kill, just checks)
          process.kill(pid, 0);
        } catch (error) {
          // Process is dead, run cleanup and remove from tracking
          logger.debug(`[DAEMON RUN] Removing stale session with PID ${pid} (process no longer exists)`);
          onChildExited(pid);
        }
      }

      // Check if daemon needs update
      // If version on disk is different from the one in package.json - we need to restart
      // BIG if - does this get updated from underneath us on npm upgrade?
      let projectVersion: string;
      try {
        projectVersion = JSON.parse(readFileSync(join(projectPath(), 'package.json'), 'utf-8')).version;
      } catch (error) {
        // package.json may be temporarily missing or corrupted during npm upgrade
        logger.debug('[DAEMON RUN] Failed to read package.json for version check, skipping this heartbeat', error);
        heartbeatRunning = false;
        return;
      }
      if (projectVersion !== configuration.currentCliVersion) {
        logger.debug('[DAEMON RUN] Daemon is outdated, triggering self-restart with latest version, clearing heartbeat interval');
        await handOverToInstalledVersion();
      }

      // Before wrecklessly overriting the daemon state file, we should check if we are the ones who own it
      // Race condition is possible, but thats okay for the time being :D
      const daemonState = await readDaemonState();
      if (daemonState && daemonState.pid !== process.pid) {
        logger.debug('[DAEMON RUN] Somehow a different daemon was started without killing us. We should kill ourselves.')
        requestShutdown('exception', 'A different daemon was started without killing us. We should kill ourselves.')
      }

      // Refresh global CLI runtime feature flags and re-check deferred auto-updates once idle
      const justEnabled = await syncAutoUpdateFlag(heartbeatIntervalMs >= 30_000);
      if (!justEnabled && autoUpdateCoordinator?.hasPendingHappyUpdate()) {
        void autoUpdateCoordinator.evaluate();
      }

      // Heartbeat
      try {
        const updatedState: DaemonLocallyPersistedState = {
          pid: process.pid,
          httpPort: controlPort,
          startTime: fileState.startTime,
          startedWithCliVersion: packageJson.version,
          lastHeartbeat: new Date().toLocaleString(),
          daemonLogPath: fileState.daemonLogPath,
          localToken: fileState.localToken
        };
        writeDaemonState(updatedState);
        if (isDebug()) {
          logger.debug(`[DAEMON RUN] Health check completed at ${updatedState.lastHeartbeat}`);
        }
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to write heartbeat', error);
      }

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => {
      logger.debug(`[DAEMON RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);

      autoUpdateCoordinator?.stop();
      cliUpdater.stop();
      agentCliUpdater.stop();
      scheduledTaskExecutor?.stopAll();
      clearTimeout(usageInitialSyncTimer);
      clearInterval(usageSyncInterval);

      // Clear health check interval
      if (restartOnStaleVersionAndHeartbeat) {
        clearInterval(restartOnStaleVersionAndHeartbeat);
        logger.debug('[DAEMON RUN] Health check interval cleared');
      }

      // Update daemon state before shutting down
      await machineClient.updateDaemonState((state: DaemonState | null) => ({
        ...state,
        status: 'shutting-down',
        shutdownRequestedAt: Date.now(),
        shutdownSource: source
      }));

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      emulatorStreamBridge?.dispose();
      computerStreamBridge?.dispose();
      await Promise.all([
        shellExecutor?.stopAll(),
        transferExecutor?.stopAll(),
        emulatorDirectStreamServer?.stop().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to stop emulator direct stream server', error);
        }),
        emulatorWebRtcStreamServer?.stop().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to stop emulator WebRTC stream server', error);
        }),
        emulatorManager?.dispose().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to dispose emulator manager', error);
        }),
        computerDirectStreamServer?.stop().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to stop computer direct stream server', error);
        }),
        computerWebRtcStreamServer?.stop().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to stop computer WebRTC stream server', error);
        }),
        computerManager?.dispose().catch((error) => {
          logger.debug('[DAEMON RUN] Failed to dispose computer manager', error);
        }),
      ]);

      localTerminalServer.stop();
      await terminalWebRtcServer?.stop().catch((error) => {
        logger.debug('[DAEMON RUN] Failed to stop terminal WebRTC server', error);
      });
      machineClient.shutdown();
      await stopControlServer();
      await cleanupDaemonState();
      await stopCaffeinate();
      await releaseDaemonLock(daemonLockHandle);

      logger.debug('[DAEMON RUN] Cleanup completed, exiting process');
      process.exit(0);
    };

    logger.debug('[DAEMON RUN] Daemon started successfully, waiting for shutdown request');

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[DAEMON RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    process.exit(1);
  }
}
