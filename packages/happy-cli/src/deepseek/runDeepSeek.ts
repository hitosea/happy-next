/**
 * DeepSeek CLI Entry Point
 *
 * Runs DeepSeek Harness (`dsh --profile acp`) as a Happy session:
 * - Model and reasoning effort switch in place via ACP `session/set_config_option`.
 * - Permission modes map to `DSH_PERMISSION_MODE` (`default` -> `workspace-write`,
 *   `read-only` / `plan` -> `read-only`, `yolo` -> `danger-full-access`). Switching
 *   between different sandbox presets cleanly restarts `dsh` and restores the exact
 *   conversation with ACP `session/resume`.
 * - Interactive `AskUserQuestion` and `/plan` + `ExitPlanMode` are bridged via Happy's
 *   HTTP MCP server (`mcp__happy__ask_user_question`, `mcp__happy__exit_plan_mode`) so
 *   the app renders its native question and plan review cards with zero DSH private hacks.
 */

import { randomUUID } from 'node:crypto';
import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { isPermissionModeForAgent, type DeepSeekPermissionMode } from 'happy-wire';
import { IdleSubprocessController } from '@/utils/idleSubprocessStop';
import { IdleSessionHibernateController, registerInPlaceRestartRpc } from '@/utils/idleSessionHibernate';
import { captureHibernationExtraEnv, isWakeInPlace, resolveSessionTag, takeWakeEffort, takeWakeModelMode } from '@/daemon/hibernatedSessions';
import { readInitialPermissionModeEnv } from '@/cli/subsession';

import { ApiClient } from '@/api/api';
import { logger } from '@/ui/logger';
import { isDebug } from '@/utils/env';
import { Credentials, readSettings } from '@/persistence';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { initialMachineMetadata } from '@/daemon/machineMetadata';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { createMcpContext } from '@/agent/mcp';
import type { InteractiveQuestionItem } from '@/claude/utils/startHappyServer';
import { inlinePreviewHtmlFileArgs } from '@/utils/previewHtmlFile';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { stopCaffeinate } from '@/utils/caffeinate';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { ApiSessionClient } from '@/api/apiSession';
import { parseClear, parseCompact } from '@/parsers/specialCommands';
import { BUILTIN_SLASH_COMMANDS, expandBuiltinSlashCommand, syncBuiltinCommands } from '@/commands/builtinCommands';
import { expandOrchestratorSlashCommand, ORCHESTRATOR_SLASH_COMMANDS } from '@/orchestrator/slashCommands';
import { enrichAcpCommands } from '@/commands/acpCommandMetadata';
import { addDeepSeekSlashCommands } from '@/deepseek/skills';
import { syncOrchestratorAssets } from '@/orchestrator/skillSync';
import type { AcpBackend } from '@/agent/acp/AcpBackend';
import type { AgentMessage } from '@/agent';
import { handleConfigMetadataEvent } from '@/agent/acp/sessionUpdateHandlers';
import { extractConfigOptionsFromPayload } from '@/agent/acp/sessionConfigMetadata';
import { createDeepSeekBackend, DEEPSEEK_PERMISSION_ENV } from '@/agent/factories/deepseek';
import { decodeDeepSeekModelValue, encodeDeepSeekModelValue, shouldHideDeepSeekModelGroups } from '@/deepseek/models';
import { deepSeekEventsToAcpUpdates, deepSeekUsageAfter, readDeepSeekTranscript } from '@/deepseek/transcript';
import { DeepSeekPermissionHandler, HAPPY_TOOLS_APPROVED_WITHOUT_ASKING } from '@/deepseek/utils/permissionHandler';
import { DeepSeekSteerBridge } from '@/deepseek/steering';
import type { ImageContent, PermissionMode } from '@/api/types';
import { stageAndAppendImagesToPrompt } from '@/utils/stageImages';
import { getFirstTurnInstruction } from '@/orchestrator/firstTurnInstruction';
import { parseOptionsFromText } from '@/gemini/utils/optionsParser';
import { buildAcpBackfillMessages } from '@/agent/acp/backfill';
import {
  composeAcpSystemPrompt,
  resolveAppendSystemPromptUpdate,
  takeSpawnAppendSystemPrompt,
} from '@/agent/acp/sessionInstructions';
import {
  DEEPSEEK_RESUME_SESSION_ID_ENV,
  deepSeekAuthErrorMessage,
  deepSeekNotFoundMessage,
  isDeepSeekAuthError,
  resolveDeepSeekCommand,
  sanitizeDeepSeekErrorText,
} from '@/deepseek/constants';
import {
  SessionUsageController,
  fetchDeepSeekAccountUsage,
  hasDeepSeekApiKey,
  registerSessionUsageHandler,
} from '@/accountUsage';

type DeepSeekMode = {
  permissionMode: DeepSeekPermissionMode;
  /** Clean Happy model code (e.g. `deepseek-v4-pro`); null means `dsh`'s own default. */
  model: string | null;
  /** Reasoning effort id (e.g. `high`, `max`, `low`, `off`); null means the model's default. */
  effort: string | null;
  appendSystemPrompt?: string;
  originalUserMessage: string;
  images?: ImageContent[];
};

const INTERRUPTED_MESSAGE = '[Request interrupted by user]';

const PLAN_MODE_GUIDANCE = [
  '[Plan Mode Active]',
  'You are currently in plan mode (read-only sandbox).',
  '- Explore the codebase using read-only tools and design a clear, complete implementation plan.',
  '- Do NOT modify files, run mutating commands, or implement changes yet.',
  '- If requirements are ambiguous, use `mcp__happy__ask_user_question` to clarify with the user.',
  '- When your plan is ready, submit it for review by calling `mcp__happy__exit_plan_mode` with the full Markdown plan (starting with a `#` heading).',
  '- Wait for approval before implementing.',
].join('\n');

const PLAN_MODE_EXIT_NOTICE = '[Plan Mode Exited] Plan mode is now off. You may proceed with normal implementation.';

export type ParsedPlanCommand =
  | { action: 'enter'; prompt: string | null }
  | { action: 'exit'; prompt: null };

export type ParsedCompactCommand = {
  args: string | null;
};

export type DeepSeekContextUsage = { used: number; size: number };

export function parseDeepSeekContextUsage(payload: unknown): DeepSeekContextUsage | null {
  if (!payload || typeof payload !== 'object') return null;
  const { used, size } = payload as { used?: unknown; size?: unknown };
  if (
    typeof used !== 'number'
    || typeof size !== 'number'
    || !Number.isFinite(used)
    || !Number.isFinite(size)
    || used <= 0
    || size <= 0
  ) {
    return null;
  }
  return { used, size };
}

function isSameDeepSeekContextUsage(a: DeepSeekContextUsage | null, b: DeepSeekContextUsage | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.used === b.used && a.size === b.size;
}

export class DeepSeekContextUsageTracker {
  contextUsage: DeepSeekContextUsage | null = null;
  lastSentContextUsage: DeepSeekContextUsage | null = null;

  constructor(private readonly send: (usage: DeepSeekContextUsage) => void) {}

  reset(): void {
    this.contextUsage = null;
    this.lastSentContextUsage = null;
  }

  handleUsageUpdate(payload: unknown, compacting: boolean): boolean {
    const valid = parseDeepSeekContextUsage(payload);
    if (!valid) return false;
    this.contextUsage = valid;
    if (compacting) return false;
    return this.sendIfChanged();
  }

  sendIfChanged(force = false): boolean {
    if (!this.contextUsage) return false;
    if (!force && isSameDeepSeekContextUsage(this.contextUsage, this.lastSentContextUsage)) {
      return false;
    }
    const next = { used: this.contextUsage.used, size: this.contextUsage.size };
    this.lastSentContextUsage = next;
    this.send(next);
    return true;
  }

  preparePostCompactionUsage(usage: DeepSeekContextUsage | null): void {
    if (usage) {
      const next = { used: usage.used, size: usage.size };
      this.contextUsage = next;
      this.lastSentContextUsage = next;
    } else {
      this.reset();
    }
  }

  sendPostCompactionUsage(usage: DeepSeekContextUsage): void {
    const next = { used: usage.used, size: usage.size };
    if (!this.contextUsage) {
      this.contextUsage = next;
    }
    this.lastSentContextUsage = next;
    this.send(next);
  }
}

/** Parses `/plan`, `/plan off`, and `/plan <message>` matching DeepSeek Harness conventions. */
export function parseDeepSeekPlanCommand(text: string): ParsedPlanCommand | null {
  const trimmed = text.trim();
  if (trimmed === '/plan') return { action: 'enter', prompt: null };
  if (!trimmed.startsWith('/plan ') && !trimmed.startsWith('/plan\t') && !trimmed.startsWith('/plan\n')) return null;
  const rest = trimmed.slice(5).trim();
  if (!rest) return { action: 'enter', prompt: null };
  if (rest.toLowerCase() === 'off') return { action: 'exit', prompt: null };
  return { action: 'enter', prompt: rest };
}

/** Parses `/compact` and `/compact <args>` (DeepSeek `/compact` rejects arguments). */
export function parseDeepSeekCompactCommand(text: string): ParsedCompactCommand | null {
  const trimmed = text.trim();
  if (trimmed === '/compact') return { args: null };
  if (!trimmed.startsWith('/compact ') && !trimmed.startsWith('/compact\t') && !trimmed.startsWith('/compact\n')) {
    return null;
  }
  const rest = trimmed.slice('/compact'.length).trim();
  return { args: rest || null };
}

/**
 * Rewrites `dsh`'s opaque `JSON.stringify([provider, model])` values inside `configOptions`
 * to clean Happy model codes, while collecting the exact `code -> rawValue` map for round-tripping.
 */
function normalizeDeepSeekConfigOptions(
  configOptions: SessionConfigOption[],
): { normalized: SessionConfigOption[]; rawModelByCode: Map<string, string>; modelConfigId: string; effortConfigId: string } {
  const rawModelByCode = new Map<string, string>();
  let modelConfigId = 'model';
  let effortConfigId = 'reasoning_effort';

  const normalized = configOptions.map((option) => {
    if (option.type !== 'select') return option;
    if (option.category === 'thought_level') {
      effortConfigId = option.id;
      return option;
    }
    if (option.category !== 'model') return option;

    modelConfigId = option.id;
    const decodeEntry = (entry: { value: string; name: string; description?: string | null }) => {
      const decoded = decodeDeepSeekModelValue(entry.value);
      rawModelByCode.set(decoded.code, entry.value);
      return { ...entry, value: decoded.code, _provider: decoded.provider, _model: decoded.model };
    };

    const currentDecoded = decodeDeepSeekModelValue(option.currentValue);
    rawModelByCode.set(currentDecoded.code, option.currentValue);

    const stripSyntheticStaleDefault = (
      entries: Array<{ value: string; name: string; description?: string | null; _provider: string; _model: string }>,
    ) => {
      const hasNamedOfficialEntry = entries.some(
        (entry) => entry._provider === 'deepseek-official' && entry.name !== entry._model,
      );
      return entries
        .filter((entry) => !(
          hasNamedOfficialEntry
          && entry._provider === 'deepseek-official'
          && entry.value === currentDecoded.code
          && entry.name === entry._model
          && !entry.description
        ))
        .map(({ _provider: _p, _model: _m, ...clean }) => clean);
    };

    // ACP select options are either all groups or all flat entries.
    const isGrouped = option.options.some((item) => 'options' in item && Array.isArray(item.options));
    let mappedOptions: SessionConfigOption['options'];
    if (isGrouped) {
      const providers = new Set<string>();
      const rawGroups = option.options as Array<{ group: string; name: string; options: Array<{ value: string; name: string; description?: string | null }> }>;
      const groupedOptions = rawGroups
        .map((group) => {
          const rawEntries = group.options.map(decodeEntry);
          const kept = stripSyntheticStaleDefault(rawEntries);
          for (const entry of rawEntries) {
            if (kept.some((item) => item.value === entry.value)) providers.add(entry._provider);
          }
          return { ...group, options: kept };
        })
        .filter((group) => group.options.length > 0);
      mappedOptions = shouldHideDeepSeekModelGroups(providers)
        ? groupedOptions.flatMap((group) => group.options)
        : groupedOptions;
    } else {
      mappedOptions = stripSyntheticStaleDefault((option.options as Array<{ value: string; name: string; description?: string | null }>).map(decodeEntry));
    }

    return {
      ...option,
      currentValue: currentDecoded.code,
      options: mappedOptions,
    } as SessionConfigOption;
  });

  return { normalized, rawModelByCode, modelConfigId, effortConfigId };
}

export async function runDeepSeek(opts: {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
}): Promise<void> {
  const wakingInPlace = isWakeInPlace();
  const sessionTag = resolveSessionTag();
  const deepSeekCommand = resolveDeepSeekCommand();
  connectionState.setBackend('DeepSeek');

  const api = await ApiClient.create(opts.credentials);

  const settings = await readSettings();
  const machineId = settings?.machineId;
  if (!machineId) {
    logger.debug('[DeepSeek] No machine ID found in settings');
    process.exit(1);
  }
  await api.getOrCreateMachine({ machineId, metadata: initialMachineMetadata });

  //
  // Happy session
  //

  const resumeSessionId = process.env[DEEPSEEK_RESUME_SESSION_ID_ENV]?.trim() || undefined;
  const { state, metadata } = createSessionMetadata({
    flavor: 'deepseek',
    machineId,
    startedBy: opts.startedBy,
    historyBackfill: !!resumeSessionId && !wakingInPlace,
  });
  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });

  let session: ApiSessionClient;
  let permissionHandler: DeepSeekPermissionHandler | undefined;
  let isProcessingMessage = false;
  let pendingSessionSwap: ApiSessionClient | null = null;
  // Typed through a cast: TS would otherwise narrow it to null, since only closures assign it.
  let steerBridge = null as DeepSeekSteerBridge | null;
  let canSteer = false;
  let canCompact = false;
  let compacting = false;
  let activeManualCompactionAbort: AbortController | null = null;

  const supportsAccountUsage = hasDeepSeekApiKey();
  const syncSessionCapabilities = (target: ApiSessionClient = session) => {
    target.updateCapabilities((capabilities) => {
      const base = addDeepSeekSlashCommands(capabilities, process.cwd(), { includeCompact: canCompact });
      return {
        ...base,
        ...(canSteer ? { canSteer: true } : {}),
        supportsAccountUsage,
        accountUsageMode: supportsAccountUsage ? 'live-pull' : 'unsupported',
        supportsSideQuestion: false,
      };
    });
  };

  const adoptSession = (next: ApiSessionClient) => {
    session = next;
    permissionHandler?.updateSession(next);
    syncSessionCapabilities(next);
  };

  const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
    api,
    sessionTag,
    metadata,
    state,
    response,
    onSessionSwap: (newSession) => {
      if (isProcessingMessage) {
        pendingSessionSwap = newSession;
        return;
      }
      adoptSession(newSession);
    },
  });
  syncOrchestratorAssets();
  syncBuiltinCommands();
  adoptSession(initialSession);
  session = initialSession;

  const sessionTitle = process.env.HAPPY_SESSION_TITLE?.trim();
  const pinInitialTitle = Boolean(sessionTitle && process.env.HAPPY_SESSION_TITLE_PINNED === '1');
  if (sessionTitle) {
    session.updateMetadata((current) => ({
      ...current,
      summary: { text: sessionTitle, updatedAt: Date.now() },
      ...(pinInitialTitle ? { summaryPinned: true } : {}),
    }));
  }

  if (response) {
    const result = await notifyDaemonSessionStarted(response.id, metadata).catch((error) => ({ error }));
    logger.debug('[DeepSeek] Reported session to daemon', result);
  }

  //
  // Incoming user messages & mode state
  //

  const messageQueue = new MessageQueue2<DeepSeekMode>((mode) => hashObject({
    permissionMode: mode.permissionMode,
    model: mode.model,
    effort: mode.effort,
    appendSystemPrompt: mode.appendSystemPrompt,
  }));

  const initialPermModeRaw = readInitialPermissionModeEnv() ?? session.getMetadataSnapshot()?.permissionMode ?? undefined;
  let desiredPermissionMode: DeepSeekPermissionMode =
    initialPermModeRaw && isPermissionModeForAgent('deepseek', initialPermModeRaw)
      ? (initialPermModeRaw as DeepSeekPermissionMode)
      : 'default';
  let previousNonPlanMode: DeepSeekPermissionMode = desiredPermissionMode === 'plan' ? 'default' : desiredPermissionMode;
  let planGuidanceActive = false;
  let desiredModel: string | null = takeWakeModelMode();
  let desiredEffort: string | null = takeWakeEffort();
  let desiredAppendSystemPrompt = takeSpawnAppendSystemPrompt();
  const firstTurnInstruction = getFirstTurnInstruction(process.env, {
    includeChatTitle: !(pinInitialTitle || session.isTitlePinned),
  });

  const setDesiredPermissionMode = (next: DeepSeekPermissionMode) => {
    if (next !== 'plan') previousNonPlanMode = next;
    desiredPermissionMode = next;
    permissionHandler?.setPermissionMode(next);
  };

  session.onUserMessage((message, hooks) => {
    const requestedMode = message.meta?.permissionMode;
    if (requestedMode && isPermissionModeForAgent('deepseek', requestedMode)) {
      setDesiredPermissionMode(requestedMode as DeepSeekPermissionMode);
    }
    if (message.meta && 'model' in message.meta) {
      desiredModel = message.meta.model && message.meta.model !== 'default' ? message.meta.model : null;
      desiredEffort = message.meta.reasoningEffort || null;
    }
    desiredAppendSystemPrompt = resolveAppendSystemPromptUpdate(desiredAppendSystemPrompt, message.meta);

    const originalUserMessage = message.content.text;
    const planCommand = parseDeepSeekPlanCommand(originalUserMessage);
    if (planCommand) {
      if (planCommand.action === 'enter') {
        setDesiredPermissionMode('plan');
        session.sendSessionEvent({ type: 'message', message: 'Entered plan mode (read-only sandbox).' });
        if (!planCommand.prompt) {
          sendReadyIfIdle();
          return;
        }
      } else {
        setDesiredPermissionMode(previousNonPlanMode);
        session.sendSessionEvent({ type: 'message', message: `Exited plan mode (switched to ${previousNonPlanMode}).` });
        sendReadyIfIdle();
        return;
      }
    }

    const effectiveRawText = planCommand?.prompt ?? originalUserMessage;
    const images = message.content.type === 'mixed' && 'images' in message.content ? message.content.images : [];
    const prompt = expandOrchestratorSlashCommand(effectiveRawText)?.prompt
      ?? expandBuiltinSlashCommand(effectiveRawText)?.prompt
      ?? effectiveRawText;

    const queueMode = {
      permissionMode: desiredPermissionMode,
      model: desiredModel,
      effort: desiredEffort,
      appendSystemPrompt: desiredAppendSystemPrompt,
      originalUserMessage,
      images: images.length > 0 ? images : undefined,
    };
    if (parseCompact(originalUserMessage).isCompact || parseClear(originalUserMessage).isClear) {
      messageQueue.pushIsolate(prompt, queueMode, hooks);
    } else {
      messageQueue.push(prompt, queueMode, hooks);
    }
  });

  //
  // Terminal UI
  //

  const messageBuffer = new MessageBuffer();
  const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
  let inkInstance: { unmount: () => void } | null = null;
  let shouldExit = false;
  let displayedModel = 'default';

  let thinking = false;
  session.keepAlive(thinking, 'remote');
  const keepAliveInterval = setInterval(() => session.keepAlive(thinking, 'remote'), 2000);

  const setThinking = (value: boolean) => {
    thinking = value;
    session.keepAlive(thinking, 'remote');
  };

  const sendReady = () => {
    session.sendSessionEvent({ type: 'ready' });
    try {
      api.push().sendCompletionToAllDevices("It's ready!", 'DeepSeek is waiting for your command', { sessionId: session.sessionId });
    } catch (pushError) {
      logger.debug('[DeepSeek] Failed to send ready push', pushError);
    }
    session.flush().finally(() => {
      session.updateAgentState((current) => ({ ...current, taskCompleted: Date.now() }));
    });
  };

  /** A bare `/plan` or `/plan off` sent mid-turn must not report the running turn as finished. */
  const sendReadyIfIdle = () => {
    if (!isProcessingMessage && messageQueue.size() === 0) sendReady();
  };

  const sendAgentText = (text: string) => {
    messageBuffer.addMessage(text, 'status');
    session.sendAgentMessage('deepseek', { type: 'message', message: text });
  };

  //
  // Interactive MCP bridge (`AskUserQuestion` & `ExitPlanMode`)
  //

  permissionHandler = new DeepSeekPermissionHandler(session, api.push());

  /**
   * Pairs DSH's ACP `tool_call` (stdout) with our HTTP MCP handler invocation. The two travel
   * on different channels, so either may arrive first: ids seen first wait in `ids`, handlers
   * that arrive first wait in `waiters`. A handler that gives up waiting uses a random id and
   * counts as `orphaned`, so its late `tool_call` is dropped instead of being paired with the
   * next call of the same tool.
   */
  type InteractiveTool = 'AskUserQuestion' | 'ExitPlanMode';
  const interactiveCalls: Record<InteractiveTool, { ids: string[]; waiters: Array<(id: string) => void>; orphaned: number }> = {
    AskUserQuestion: { ids: [], waiters: [], orphaned: 0 },
    ExitPlanMode: { ids: [], waiters: [], orphaned: 0 },
  };

  const INTERACTIVE_CALL_PAIR_TIMEOUT_MS = 3000;

  const claimInteractiveCallId = (tool: InteractiveTool): Promise<string> => {
    const calls = interactiveCalls[tool];
    const queued = calls.ids.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      const waiter = (id: string) => {
        clearTimeout(timer);
        resolve(id);
      };
      const timer = setTimeout(() => {
        calls.waiters = calls.waiters.filter((w) => w !== waiter);
        calls.orphaned++;
        logger.debug(`[DeepSeek] ${tool} MCP call arrived without an ACP tool_call; using a fresh id`);
        resolve(randomUUID());
      }, INTERACTIVE_CALL_PAIR_TIMEOUT_MS);
      calls.waiters.push(waiter);
    });
  };

  const registerInteractiveCallId = (tool: InteractiveTool, id: string) => {
    const calls = interactiveCalls[tool];
    const waiter = calls.waiters.shift();
    if (waiter) {
      waiter(id);
    } else if (calls.orphaned > 0) {
      calls.orphaned--;
    } else {
      calls.ids.push(id);
    }
  };

  const resetInteractiveCalls = () => {
    for (const calls of Object.values(interactiveCalls)) {
      calls.ids.length = 0;
      calls.orphaned = 0;
      // Pending waiters keep their timers and fall back to a fresh id on their own.
    }
  };

  const handleAskUserQuestion = async (callId: string, questions: InteractiveQuestionItem[]) => {
    try {
      const result = await permissionHandler!.handleToolCall(callId, 'AskUserQuestion', { questions });
      if (result.decision === 'approved' || result.decision === 'approved_for_session') {
        return { answers: result.answers ?? {} };
      }
      return { cancelled: true as const };
    } catch (error) {
      logger.debug('[DeepSeek] AskUserQuestion aborted/cancelled', error);
      return { cancelled: true as const };
    }
  };

  const handleExitPlanMode = async (callId: string, plan: string) => {
    try {
      const result = await permissionHandler!.handleToolCall(callId, 'ExitPlanMode', { plan });
      if (result.decision === 'approved' || result.decision === 'approved_for_session') {
        const nextMode: DeepSeekPermissionMode = result.mode && isPermissionModeForAgent('deepseek', result.mode) && result.mode !== 'plan'
          ? result.mode as DeepSeekPermissionMode
          : previousNonPlanMode;
        setDesiredPermissionMode(nextMode);
        planGuidanceActive = false;
        permissionHandler!.markPlanExitedForTurn();
        return { approved: true };
      }
      return {
        approved: false,
        feedback: 'The user did not approve the plan. Ask clarifying questions or revise the plan before calling exit_plan_mode again.',
      };
    } catch (error) {
      logger.debug('[DeepSeek] ExitPlanMode aborted/cancelled', error);
      return { approved: false, feedback: 'Plan review was cancelled by the user.' };
    }
  };

  const mcp = await createMcpContext(session, {
    shouldOmitInteractiveTools: () => steerBridge?.hasInteractiveTools() === true,
    interactiveTools: {
      askUserQuestion: async ({ questions }) => {
        const callId = await claimInteractiveCallId('AskUserQuestion');
        return handleAskUserQuestion(callId, questions);
      },
      exitPlanMode: async ({ plan }) => {
        const callId = await claimInteractiveCallId('ExitPlanMode');
        return handleExitPlanMode(callId, plan);
      },
    },
  });
  const mcpServers = mcp.configForHttp();

  //
  // DeepSeek ACP backend state
  //

  let deepSeekBackend = null as AcpBackend | null;
  let runningDshPermissionMode: string | null = null;
  let appliedSystemPrompt: string | undefined;
  let hasSessionHistory = Boolean(resumeSessionId);
  /** Conversation to restore on the next dsh start; kept when a start fails so the next one retries it. */
  let deepSeekSessionId: string | undefined = resumeSessionId;
  /** Serializes every dsh start/restart so an idle mode switch and an incoming turn never race. */
  let backendLock: Promise<unknown> = Promise.resolve();
  const withBackendLock = <T>(task: () => Promise<T>): Promise<T> => {
    const run = backendLock.then(task);
    backendLock = run.catch(() => undefined);
    return run;
  };
  let modelConfigId = 'model';
  let effortConfigId = 'reasoning_effort';
  let rawModelByCode = new Map<string, string>();
  let appliedModel: string | null = null;
  let appliedEffort: string | null = null;
  let defaultModel: string | null = null;
  const contextUsageTracker = new DeepSeekContextUsageTracker((usage) => {
    session.sendAgentMessage('deepseek', {
      type: 'token_count',
      context_used_tokens: usage.used,
      context_window_size: usage.size,
      id: randomUUID(),
    });
  });
  let usageReportedThrough = -1;

  let accumulatedResponse = '';
  let accumulatedThinking = '';
  let abortRequested = false;
  let abortFeedbackSent = false;
  let taskStartedSent = false;

  const sendAbortFeedback = () => {
    if (abortFeedbackSent) return;
    abortFeedbackSent = true;
    sendAgentText(INTERRUPTED_MESSAGE);
    session.sendAgentMessage('deepseek', { type: 'turn_aborted', id: randomUUID() });
  };

  const flushThinking = () => {
    if (accumulatedThinking.trim()) session.sendAgentMessage('deepseek', { type: 'thinking', text: accumulatedThinking });
    accumulatedThinking = '';
  };

  const flushResponse = () => {
    flushThinking();
    if (!accumulatedResponse.trim()) {
      accumulatedResponse = '';
      return;
    }
    const { text, options, rawOptionsXml } = parseOptionsFromText(accumulatedResponse);
    session.sendAgentMessage('deepseek', { type: 'message', message: options.length > 0 ? text + rawOptionsXml : text });
    accumulatedResponse = '';
  };

  const reportUsage = async (sessionId: string) => {
    const events = await readDeepSeekTranscript(sessionId);
    const { lastSeq, tokens } = deepSeekUsageAfter(events, usageReportedThrough);
    usageReportedThrough = lastSeq;
    if (tokens.total > 0) session.sendUsageReport({ key: 'deepseek-session', tokens: { ...tokens }, cost: { total: 0 } });
  };

  const sendContextUsage = (force = false) => {
    contextUsageTracker.sendIfChanged(force);
  };

  const describeError = (error: unknown): string => {
    const rawDetail = error instanceof Error
      ? [error.message, JSON.stringify((error as { data?: unknown }).data ?? '')].join(' ')
      : JSON.stringify(error);
    const detail = sanitizeDeepSeekErrorText(rawDetail);
    if (isDeepSeekAuthError(detail)) return deepSeekAuthErrorMessage();
    if (detail.includes('ENOENT')) return deepSeekNotFoundMessage(deepSeekCommand);
    return error instanceof Error ? sanitizeDeepSeekErrorText(error.message) : detail;
  };

  const handleBackendMessage = (msg: AgentMessage) => {
    switch (msg.type) {
      case 'model-output':
        if (!msg.textDelta) break;
        flushThinking();
        if (accumulatedResponse) {
          messageBuffer.updateLastMessage(msg.textDelta, 'assistant');
        } else {
          messageBuffer.removeLastMessage('system');
          messageBuffer.addMessage(msg.textDelta, 'assistant');
        }
        accumulatedResponse += msg.textDelta;
        break;

      case 'status':
        logger.debug(`[DeepSeek] Status: ${msg.status}`, msg.detail);
        if (msg.status === 'running' && !taskStartedSent) {
          taskStartedSent = true;
          session.sendAgentMessage('deepseek', { type: 'task_started', id: randomUUID() });
          messageBuffer.addMessage('Thinking...', 'system');
        }
        break;

      case 'tool-call': {
        flushResponse();
        if (!steerBridge?.hasInteractiveTools() && (msg.toolName === 'AskUserQuestion' || msg.toolName === 'ExitPlanMode')) {
          registerInteractiveCallId(msg.toolName, msg.callId);
        }
        const input = inlinePreviewHtmlFileArgs(msg.toolName, msg.args) ?? {};
        messageBuffer.addMessage(`Executing: ${msg.toolName} ${JSON.stringify(msg.args ?? {}).substring(0, 100)}`, 'tool');
        session.sendAgentMessage('deepseek', { type: 'tool-call', name: msg.toolName, callId: msg.callId, input, id: randomUUID() });
        break;
      }

      case 'tool-result': {
        // If dsh finished or timed out a tool call while a permission / interactive request was
        // still pending (e.g. HTTP MCP fallback), clear it immediately so the session doesn't stay yellow.
        permissionHandler?.cancelRequest(msg.callId, 'Tool call finished before response');
        const result = msg.result;
        const output = Array.isArray(result) && result.length > 0 && result.every((item) => item?.type === 'content' && item?.content)
          ? { content: result.map((item) => item.content) }
          : result;
        messageBuffer.addMessage(`Result: ${JSON.stringify(result ?? '').substring(0, 200)}`, 'result');
        session.sendAgentMessage('deepseek', { type: 'tool-result', callId: msg.callId, output, id: randomUUID() });
        break;
      }

      case 'fs-edit':
        messageBuffer.addMessage(`File edit: ${msg.description}`, 'tool');
        session.sendAgentMessage('deepseek', { type: 'file-edit', description: msg.description, filePath: msg.path || 'unknown', id: randomUUID() });
        break;

      case 'permission-request': {
        const payload = (msg.payload ?? {}) as { toolName?: string };
        if (HAPPY_TOOLS_APPROVED_WITHOUT_ASKING.includes(payload.toolName ?? '')) break;
        session.sendAgentMessage('deepseek', {
          type: 'permission-request',
          permissionId: msg.id,
          toolName: payload.toolName || msg.reason || 'unknown',
          description: msg.reason || payload.toolName || '',
          options: payload,
        });
        break;
      }

      case 'event': {
        if (msg.name === 'usage_update') {
          contextUsageTracker.handleUsageUpdate(msg.payload, compacting);
          break;
        }
        if (msg.name === 'config_options_update') {
          const rawConfigOptions = extractConfigOptionsFromPayload(msg.payload) ?? [];
          const {
            normalized,
            rawModelByCode: nextMap,
            modelConfigId: nextModelId,
            effortConfigId: nextEffortId,
          } = normalizeDeepSeekConfigOptions(rawConfigOptions);
          rawModelByCode = nextMap;
          modelConfigId = nextModelId;
          effortConfigId = nextEffortId;
          const current = (category: string) => normalized.find((option) => option.type === 'select' && option.category === category)?.currentValue ?? null;
          appliedModel = current('model') ?? appliedModel;
          appliedEffort = current('thought_level') || null;
          displayedModel = appliedModel ?? displayedModel;
          messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
          handleConfigMetadataEvent(msg.name, { configOptions: normalized }, session.updateMetadata.bind(session), session.updateCapabilities.bind(session));
          break;
        }
        if (handleConfigMetadataEvent(msg.name, msg.payload, session.updateMetadata.bind(session), session.updateCapabilities.bind(session), {
          enrichCommands: (commands) => enrichAcpCommands(commands, { agent: 'deepseek', cwd: process.cwd() }),
          preservedCommandNames: [
            ...BUILTIN_SLASH_COMMANDS,
            ...ORCHESTRATOR_SLASH_COMMANDS,
            'plan',
            ...(canCompact ? ['compact'] : []),
          ],
        })) {
          break;
        }
        if (msg.name === 'thinking') {
          const text = String((msg.payload as { text?: string } | undefined)?.text ?? '');
          messageBuffer.updateLastMessage(`[Thinking] ${text.substring(0, 100)}...`, 'system');
          if (accumulatedResponse) flushResponse();
          accumulatedThinking += text;
        }
        break;
      }

      default:
        break;
    }
  };

  const closeSteerBridge = () => {
    const current = steerBridge;
    steerBridge = null;
    current?.close();
  };

  /**
   * Starts `dsh --profile acp`, restoring `deepSeekSessionId` when set. Returns whether that
   * conversation was restored; when it wasn't, the user is told the chat starts fresh.
   * Only call it while holding `backendLock`.
   */
  const startBackend = async (
    permissionMode: DeepSeekPermissionMode,
    appendSystemPrompt: string | null | undefined = desiredAppendSystemPrompt,
  ): Promise<boolean> => {
    const targetDshMode = DEEPSEEK_PERMISSION_ENV[permissionMode] ?? 'workspace-write';
    const targetResumeSessionId = hasSessionHistory ? deepSeekSessionId : undefined;
    const systemPrompt = composeAcpSystemPrompt({
      appendSystemPrompt,
      firstTurnInstruction,
    });
    closeSteerBridge();
    let bridge: DeepSeekSteerBridge | null = null;
    try {
      bridge = await DeepSeekSteerBridge.create({
        onReady: () => {
          const nextCanCompact = (bridge ?? steerBridge)?.hasCompaction() === true;
          const changed = !canSteer || canCompact !== nextCanCompact;
          canSteer = true;
          canCompact = nextCanCompact;
          if (changed) {
            syncSessionCapabilities();
          }
        },
        onDisconnect: () => {
          compacting = false;
        },
        onResult: (pendingId, outcome) => {
          // On the wall after what DeepSeek wrote before taking it in
          flushResponse();
          session.reportPendingSteer(pendingId, outcome);
        },
        interactiveTools: {
          askUserQuestion: ({ callId, questions }) => handleAskUserQuestion(callId, questions),
          exitPlanMode: ({ callId, plan }) => handleExitPlanMode(callId, plan),
          onCancel: (callId) => permissionHandler?.cancelRequest(callId, 'Tool call aborted'),
        },
        compaction: {
          onStart: () => {
            flushResponse();
            compacting = true;
            messageBuffer.addMessage('Compaction started', 'status');
            session.sendSessionEvent({ type: 'message', message: 'Compaction started' });
          },
          onEnd: (event) => {
            compacting = false;
            if (event.ok) {
              const summary = event.summary?.trim() || 'Context compacted.';
              const compactUsage = typeof event.usedTokens === 'number'
                && typeof event.contextWindow === 'number'
                && event.contextWindow > 0
                ? { used: event.usedTokens, size: event.contextWindow }
                : null;
              contextUsageTracker.preparePostCompactionUsage(compactUsage);
              session.sendCompactSummary(summary);
              void session.flush().catch(() => undefined).finally(() => {
                messageBuffer.addMessage('Compaction completed', 'status');
                session.sendSessionEvent({ type: 'message', message: 'Compaction completed' });
                if (compactUsage) {
                  contextUsageTracker.sendPostCompactionUsage(compactUsage);
                }
              });
            } else {
              const errDetail = event.error?.trim();
              const errMsg = errDetail ? `Compaction failed: ${errDetail}` : 'Compaction failed';
              messageBuffer.addMessage(errMsg, 'status');
              session.sendSessionEvent({ type: 'message', message: errMsg });
            }
          },
        },
      });
      steerBridge = bridge;
    } catch (error) {
      logger.debug('[DeepSeek] Failed to start steer bridge; continuing without steering', error);
    }
    const backend = createDeepSeekBackend({
      cwd: process.cwd(),
      mcpServers,
      permissionHandler,
      permissionMode,
      systemPrompt,
      resumeSessionId: targetResumeSessionId,
      steerBridge: bridge?.config,
    });
    backend.onMessage(handleBackendMessage);
    appliedModel = null;
    appliedEffort = null;
    appliedSystemPrompt = undefined;
    contextUsageTracker.reset();
    try {
      await backend.startSession();
    } catch (error) {
      closeSteerBridge();
      await backend.dispose();
      throw error;
    }
    deepSeekBackend = backend;
    runningDshPermissionMode = targetDshMode;
    appliedSystemPrompt = systemPrompt;
    defaultModel ??= appliedModel;
    const deepseekSessionId = backend.getSessionId() ?? undefined;
    deepSeekSessionId = deepseekSessionId;
    session.updateMetadata((current) => ({ ...current, deepseekSessionId }));
    if (deepseekSessionId) {
      const existingEvents = await readDeepSeekTranscript(deepseekSessionId);
      usageReportedThrough = deepSeekUsageAfter(existingEvents, -1).lastSeq;
    }
    const restored = !!targetResumeSessionId && deepseekSessionId === targetResumeSessionId;
    if (targetResumeSessionId && !restored) {
      hasSessionHistory = false;
      sendAgentText('The previous DeepSeek conversation could not be restored, so this session starts fresh.');
    }
    logger.debug('[DeepSeek] Session started', { deepseekSessionId, targetResumeSessionId, restored, targetDshMode, appliedModel, hasSystemPrompt: Boolean(systemPrompt) });
    return restored;
  };

  /** Starts dsh if needed, or restarts it when `DSH_PERMISSION_MODE` or the native system prompt changed. */
  const ensureSandboxPermissionMode = (
    mode: DeepSeekPermissionMode,
    appendSystemPrompt: string | null | undefined = desiredAppendSystemPrompt,
  ): Promise<void> => withBackendLock(async () => {
    permissionHandler!.setPermissionMode(mode);
    const targetDshMode = DEEPSEEK_PERMISSION_ENV[mode] ?? 'workspace-write';
    const targetSystemPrompt = composeAcpSystemPrompt({
      appendSystemPrompt,
      firstTurnInstruction,
    });
    if (deepSeekBackend && runningDshPermissionMode === targetDshMode && appliedSystemPrompt === targetSystemPrompt) return;
    if (deepSeekBackend) {
      logger.debug('[DeepSeek] Restarting dsh backend', {
        fromMode: runningDshPermissionMode,
        toMode: targetDshMode,
        systemPromptChanged: appliedSystemPrompt !== targetSystemPrompt,
        hasSessionHistory,
        sessionId: hasSessionHistory ? deepSeekSessionId : undefined,
      });
      const previous = deepSeekBackend;
      deepSeekBackend = null;
      runningDshPermissionMode = null;
      appliedSystemPrompt = undefined;
      closeSteerBridge();
      await previous.dispose();
    }
    await startBackend(mode, appendSystemPrompt);
  });

  const handleAbort = async () => {
    logger.debug('[DeepSeek] Abort requested');
    abortRequested = true;
    setThinking(false);
    messageQueue.reset();
    activeManualCompactionAbort?.abort();
    steerBridge?.cancelCompact();
    // Release any pending AskUserQuestion / ExitPlanMode MCP waits immediately
    permissionHandler?.reset();
    resetInteractiveCalls();
    const sessionId = deepSeekBackend?.getSessionId();
    if (deepSeekBackend && sessionId) {
      await deepSeekBackend.cancel(sessionId).catch((error) => logger.debug('[DeepSeek] Cancel failed', error));
    }
  };

  const handleKillSession = async () => {
    logger.debug('[DeepSeek] Kill session requested');
    await handleAbort();
    try {
      session.updateMetadata((current) => ({
        ...current,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'User terminated',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
      stopCaffeinate();
      mcp.stop();
      closeSteerBridge();
      await deepSeekBackend?.dispose();
      process.exit(0);
    } catch (error) {
      logger.debug('[DeepSeek] Error during session termination', error);
      process.exit(1);
    }
  };

  // Queued messages steered into the running turn ("插话") via the Cordis steering bridge
  let steerable = false;
  session.onPendingSteer(async (message, pendingId) => {
    const text = message.content.text;
    // Commands act on the session rather than talk to DeepSeek: they wait for their turn in the queue
    if (text.trimStart().startsWith('/')) return { accepted: false, reason: 'command' };
    if (compacting) return { accepted: false, reason: 'compacting' };
    const images = message.content.type === 'mixed' && 'images' in message.content ? message.content.images : undefined;
    const promptForSteer = await stageAndAppendImagesToPrompt(process.cwd(), text, images);
    const backend = deepSeekBackend;
    const bridge = steerBridge;
    const sessionId = backend?.getSessionId();
    if (!steerable || compacting || abortRequested || !backend || !sessionId || !bridge?.isReady()) {
      return { accepted: false, reason: compacting ? 'compacting' : 'not_running' };
    }
    const ack = await bridge.steer(sessionId, pendingId, promptForSteer);
    if (ack.accepted) {
      messageBuffer.addMessage(text, 'user');
    }
    return ack;
  });

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session, handleKillSession);
  const deepSeekUsageController = new SessionUsageController({
    provider: 'deepseek',
    defaultSource: 'api',
    defaultCapability: supportsAccountUsage ? 'live-pull' : 'unsupported',
    fetcher: ({ signal, timeoutMs }) => fetchDeepSeekAccountUsage({ signal, timeoutMs }),
  });
  registerSessionUsageHandler(session.rpcHandlerManager, deepSeekUsageController);
  session.rpcHandlerManager.registerHandler<{ mode?: PermissionMode }, boolean>('permission-mode-changed', async (payload) => {
    const mode = payload?.mode;
    if (!mode || !isPermissionModeForAgent('deepseek', mode)) {
      logger.debug('[DeepSeek] Invalid permission mode via rpc', { mode });
      return false;
    }
    setDesiredPermissionMode(mode as DeepSeekPermissionMode);
    if (!isProcessingMessage && deepSeekBackend) {
      await ensureSandboxPermissionMode(mode as DeepSeekPermissionMode).catch((error) => {
        logger.debug('[DeepSeek] Deferred sandbox mode switch after idle restart failure', error);
      });
    }
    return true;
  });

  if (hasTTY) {
    const [{ render }, ReactModule, { GeminiDisplay }] = await Promise.all([
      import('ink'),
      import('react'),
      import('@/ui/ink/GeminiDisplay'),
    ]);
    const React = ReactModule.default;
    console.clear();
    inkInstance = render(React.createElement(() => React.createElement(GeminiDisplay, {
      messageBuffer,
      logPath: isDebug() ? logger.getLogPath() : undefined,
      currentModel: displayedModel,
      agentLabel: 'DeepSeek Agent',
      onExit: async () => {
        shouldExit = true;
        await handleAbort();
      },
    })), { exitOnCtrlC: false, patchConsole: false });
    process.stdin.resume();
    process.stdin.setRawMode(true);
    process.stdin.setEncoding('utf8');
  }

  //
  // Start dsh up front so the app immediately receives models and resumed sessions backfill history.
  // When waking a hibernated session in place, defer spawning the heavy inner `dsh` subprocess until
  // the first real user message or `/compact` arrives (metadata/models and history are already intact).
  //

  if (!wakingInPlace) {
    try {
      setThinking(!!resumeSessionId);
      const restored = await withBackendLock(() => startBackend(desiredPermissionMode));
      if (restored && resumeSessionId) {
        for (let i = 0; i < 150 && !session.isConnected(); i++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        const events = await readDeepSeekTranscript(resumeSessionId);
        const updates = deepSeekEventsToAcpUpdates(events);
        if (updates.length > 0) {
          await session.sendBackfillBatch(buildAcpBackfillMessages(updates, resumeSessionId, 'deepseek'), 'replace');
        }
        sendContextUsage(true);
        messageBuffer.addMessage('Resumed previous DeepSeek conversation', 'status');
      }
    } catch (error) {
      logger.debug('[DeepSeek] Failed to start dsh', error);
      if (messageQueue.size() === 0) {
        sendAgentText(describeError(error));
      }
    } finally {
      setThinking(false);
      if (resumeSessionId) {
        session.updateMetadata((current) => ({ ...current, historyBackfill: 'done' }));
      }
    }
  } else {
    logger.debug('[DeepSeek] Waking in place: deferring dsh subprocess startup until first message', {
      resumeSessionId,
    });
  }

  //
  // Main loop
  //

  const idleHibernate = new IdleSessionHibernateController({
    eligible: opts.startedBy === 'daemon',
    isEnabled: async () => (await session.getRuntimeFeatureFlags()).idleSessionHibernateEnabled,
    canHibernate: () =>
      !shouldExit &&
      !isProcessingMessage &&
      messageQueue.size() === 0 &&
      Boolean(deepSeekBackend?.getSessionId() ?? deepSeekSessionId),
    canRestartInPlace: () =>
      !shouldExit &&
      !isProcessingMessage &&
      messageQueue.size() === 0,
    buildSnapshot: () => {
      const nativeSessionId = deepSeekBackend?.getSessionId() ?? deepSeekSessionId;
      const resolvedModelMode = desiredModel ?? displayedModel ?? undefined;
      return {
        version: 1,
        sessionId: session.sessionId,
        sessionTag,
        ...(session.getEncryptionKeyBase64() ? { encryptionKeyBase64: session.getEncryptionKeyBase64() } : {}),
        agent: 'deepseek',
        cwd: process.cwd(),
        ...(nativeSessionId ? { nativeSessionId } : {}),
        permissionMode: desiredPermissionMode,
        ...(resolvedModelMode ? { modelMode: resolvedModelMode } : {}),
        ...(desiredEffort ? { reasoningEffort: desiredEffort } : {}),
        ...(desiredAppendSystemPrompt ? { appendSystemPrompt: desiredAppendSystemPrompt } : {}),
        extraEnv: captureHibernationExtraEnv(),
        hibernatedAt: Date.now(),
      };
    },
    requestHibernate: () => session.requestHibernate(machineId),
    onHibernated: async () => {
      shouldExit = true;
      idleSubprocess.dispose();
      clearInterval(keepAliveInterval);
      stopCaffeinate();
      await session.close();
      if (deepSeekBackend) {
        const previous = deepSeekBackend;
        deepSeekBackend = null;
        closeSteerBridge();
        await previous.dispose().catch(() => {});
      }
      process.exit(0);
    },
    onLog: (m) => logger.debug(`[DeepSeek] ${m}`),
  });
  registerInPlaceRestartRpc(session.rpcHandlerManager, idleHibernate);
  const idleSubprocess = new IdleSubprocessController({
    isEnabled: async () => (await session.getRuntimeFeatureFlags()).idleSubprocessStopEnabled,
    canStop: () =>
      !shouldExit &&
      !isProcessingMessage &&
      messageQueue.size() === 0 &&
      deepSeekBackend !== null &&
      Boolean(deepSeekBackend.getSessionId() ?? deepSeekSessionId),
    onIdleStop: async () => {
      await withBackendLock(async () => {
        const previous = deepSeekBackend;
        if (!previous) return;
        deepSeekSessionId = previous.getSessionId() ?? deepSeekSessionId;
        deepSeekBackend = null;
        runningDshPermissionMode = null;
        appliedSystemPrompt = undefined;
        closeSteerBridge();
        await previous.dispose();
      });
    },
    onAfterIdle: () => {
      idleHibernate.arm();
    },
    onLog: (m) => logger.debug(`[DeepSeek] ${m}`),
  });

  // Arm idle timers immediately on startup/wake so sessions woken without receiving a
  // chat message (e.g. via a non-chat RPC) still release/hibernate once idle.
  if (!shouldExit && messageQueue.size() === 0) {
    idleSubprocess.arm();
  }

  try {
    while (!shouldExit) {
      const batch = await messageQueue.waitForMessagesAndGetAsString();
      if (!batch) {
        if (messageQueue.isClosed()) break;
        continue;
      }
      idleSubprocess.disarm();
      idleHibernate.disarm();

      if (parseClear(batch.message).isClear) {
        session.resetInitialTitleSeed();
        messageBuffer.addMessage('Context was reset', 'status');
        session.sendSessionEvent({ type: 'message', message: 'Context was reset' });
        await withBackendLock(async () => {
          const previous = deepSeekBackend;
          deepSeekBackend = null;
          runningDshPermissionMode = null;
          appliedSystemPrompt = undefined;
          hasSessionHistory = false;
          deepSeekSessionId = undefined;
          contextUsageTracker.reset();
          closeSteerBridge();
          await previous?.dispose();
        });
        permissionHandler.reset();
        permissionHandler.clearTurnFlags();
        planGuidanceActive = false;
        sendReady();
        continue;
      }

      const compactCommand = parseDeepSeekCompactCommand(batch.mode.originalUserMessage)
        ?? parseDeepSeekCompactCommand(batch.message);
      if (compactCommand) {
        messageBuffer.addMessage(batch.mode.originalUserMessage, 'user');
        isProcessingMessage = true;
        steerable = false;
        abortRequested = false;
        abortFeedbackSent = false;
        setThinking(true);
        try {
          if (compactCommand.args !== null || (batch.mode.images && batch.mode.images.length > 0)) {
            const rejectMsg = 'DeepSeek /compact does not accept arguments. Usage: /compact';
            messageBuffer.addMessage(rejectMsg, 'status');
            session.sendSessionEvent({ type: 'message', message: rejectMsg });
          } else if (!hasSessionHistory) {
            const noHistoryMsg = 'No conversation history to compact yet.';
            messageBuffer.addMessage(noHistoryMsg, 'status');
            session.sendSessionEvent({ type: 'message', message: noHistoryMsg });
          } else {
            compacting = true;
            await ensureSandboxPermissionMode(batch.mode.permissionMode, batch.mode.appendSystemPrompt);
            const backend = deepSeekBackend;
            const sessionId = backend?.getSessionId();
            const bridge = steerBridge;
            if (!backend || !sessionId || !bridge?.hasCompaction()) {
              const unavailableMsg = 'Context compaction is not available for this DeepSeek session.';
              messageBuffer.addMessage(unavailableMsg, 'status');
              session.sendSessionEvent({ type: 'message', message: unavailableMsg });
            } else {
              messageBuffer.addMessage('Compaction started', 'status');
              session.sendSessionEvent({ type: 'message', message: 'Compaction started' });
              const compactAbort = new AbortController();
              activeManualCompactionAbort = compactAbort;
              if (abortRequested) compactAbort.abort();
              const result = await bridge.compact(sessionId, compactAbort.signal);
              if (result.status === 'compacted') {
                const summary = result.summary?.trim() || 'Context compacted.';
                session.sendCompactSummary(summary);
                await session.flush();
                messageBuffer.addMessage('Compaction completed', 'status');
                session.sendSessionEvent({ type: 'message', message: 'Compaction completed' });
                if (typeof result.usedTokens === 'number' && typeof result.contextWindow === 'number' && result.contextWindow > 0) {
                  const compactUsage = { used: result.usedTokens, size: result.contextWindow };
                  contextUsageTracker.preparePostCompactionUsage(compactUsage);
                  contextUsageTracker.sendPostCompactionUsage(compactUsage);
                } else {
                  contextUsageTracker.reset();
                }
                await reportUsage(sessionId).catch((error) => logger.debug('[DeepSeek] Cannot report usage after compaction', error));
              } else if (result.status === 'noop') {
                const noopMsg = result.message?.trim() || 'No compactable history yet.';
                messageBuffer.addMessage(noopMsg, 'status');
                session.sendSessionEvent({ type: 'message', message: noopMsg });
              } else if (result.status === 'cancelled' || abortRequested) {
                const cancelMsg = 'Compaction cancelled.';
                messageBuffer.addMessage(cancelMsg, 'status');
                session.sendSessionEvent({ type: 'message', message: cancelMsg });
              } else {
                const errDetail = result.error?.trim();
                const errMsg = errDetail ? `Compaction failed: ${errDetail}` : 'Compaction failed';
                messageBuffer.addMessage(errMsg, 'status');
                session.sendSessionEvent({ type: 'message', message: errMsg });
              }
            }
          }
        } catch (error) {
          logger.debug('[DeepSeek] Manual compaction failed', error);
          const errMsg = abortRequested
            ? 'Compaction cancelled.'
            : `Compaction failed: ${describeError(error)}`;
          messageBuffer.addMessage(errMsg, 'status');
          session.sendSessionEvent({ type: 'message', message: errMsg });
        } finally {
          activeManualCompactionAbort = null;
          compacting = false;
          session.sendAgentMessage('deepseek', {
            type: abortRequested ? 'turn_aborted' : 'task_complete',
            id: randomUUID(),
          });
          setThinking(false);
          if (!shouldExit && messageQueue.size() === 0) {
            sendReady();
            idleSubprocess.arm();
          }
          isProcessingMessage = false;
          if (pendingSessionSwap) {
            adoptSession(pendingSessionSwap);
            pendingSessionSwap = null;
          }
        }
        continue;
      }

      messageBuffer.addMessage(batch.mode.originalUserMessage, 'user');
      isProcessingMessage = true;
      abortRequested = false;
      abortFeedbackSent = false;
      taskStartedSent = false;
      accumulatedResponse = '';
      accumulatedThinking = '';
      resetInteractiveCalls();
      permissionHandler.clearTurnFlags();
      setThinking(true);

      try {
        await ensureSandboxPermissionMode(batch.mode.permissionMode, batch.mode.appendSystemPrompt);
        const backend = deepSeekBackend!;

        const targetModel = batch.mode.model ?? defaultModel;
        if (targetModel && targetModel !== appliedModel) {
          const encoded = encodeDeepSeekModelValue(targetModel, rawModelByCode);
          const applied = await backend.setSessionConfigOption(modelConfigId, encoded);
          logger.debug(`[DeepSeek] Set model ${targetModel} (${encoded}): ${applied}`);
        }
        if (batch.mode.effort && batch.mode.effort !== appliedEffort) {
          const applied = await backend.setSessionConfigOption(effortConfigId, batch.mode.effort);
          logger.debug(`[DeepSeek] Set reasoning effort ${batch.mode.effort} via ${effortConfigId}: ${applied}`);
        }

        // Inject plan mode transition guidance when entering or leaving plan mode
        let promptToSend = batch.message;
        if (batch.mode.permissionMode === 'plan' && !planGuidanceActive) {
          planGuidanceActive = true;
          promptToSend = `${PLAN_MODE_GUIDANCE}\n\n${promptToSend}`;
        } else if (batch.mode.permissionMode !== 'plan' && planGuidanceActive) {
          planGuidanceActive = false;
          promptToSend = `${PLAN_MODE_EXIT_NOTICE}\n\n${promptToSend}`;
        }

        promptToSend = await stageAndAppendImagesToPrompt(process.cwd(), promptToSend, batch.mode.images);
        steerable = true;
        hasSessionHistory = true;
        await backend.sendPrompt(backend.getSessionId()!, promptToSend);
        steerable = false;
        await new Promise((resolve) => setImmediate(resolve));
      } catch (error) {
        logger.debug('[DeepSeek] Turn failed', error);
        flushResponse();
        if (!abortRequested) sendAgentText(describeError(error));
      } finally {
        steerable = false;
        compacting = false;
        await new Promise((resolve) => setImmediate(resolve));
        steerBridge?.dropUnread();
        flushResponse();
        permissionHandler.reset();
        permissionHandler.clearTurnFlags();
        resetInteractiveCalls();
        sendContextUsage();
        const usageSessionId = deepSeekBackend?.getSessionId();
        if (usageSessionId) {
          reportUsage(usageSessionId).catch((error) => logger.debug('[DeepSeek] Cannot report usage', error));
          // An app older than the field drops it when it rewrites the metadata, and resume and copy need it
          session.updateMetadata((current) => (current.deepseekSessionId === usageSessionId ? current : { ...current, deepseekSessionId: usageSessionId }));
        }
        if (abortRequested) {
          sendAbortFeedback();
        } else {
          session.sendAgentMessage('deepseek', { type: 'task_complete', id: randomUUID() });
        }
        setThinking(false);
        if (!shouldExit && messageQueue.size() === 0) {
          sendReady();
          idleSubprocess.arm();
        }
        isProcessingMessage = false;
        if (pendingSessionSwap) {
          adoptSession(pendingSessionSwap);
          pendingSessionSwap = null;
        }
      }
    }
  } finally {
    idleSubprocess.dispose();
    idleHibernate.dispose();
    logger.debug('[DeepSeek] Final cleanup');
    reconnectionHandle?.cancel();
    permissionHandler.reset();
    try {
      session.updateMetadata((current) => ({
        ...current,
        lifecycleState: 'archived',
        lifecycleStateSince: Date.now(),
        archivedBy: 'cli',
        archiveReason: 'Session ended',
      }));
      session.sendSessionDeath();
      await session.flush();
      await session.close();
    } catch (error) {
      logger.debug('[DeepSeek] Error while closing session', error);
    }
    closeSteerBridge();
    await deepSeekBackend?.dispose();
    mcp.stop();
    if (hasTTY) {
      try { process.stdin.setRawMode(false); process.stdin.pause(); } catch { /* ignore */ }
    }
    clearInterval(keepAliveInterval);
    inkInstance?.unmount();
    messageBuffer.clear();
  }
}
