/**
 * Qoder CLI Entry Point
 *
 * Runs Qoder CLI (`qodercli --acp`) as a Happy session. Unlike the Gemini runner,
 * one qodercli process serves the whole session: mode, model and effort changes are
 * applied in place over ACP before each prompt, and a resumed session restores
 * its conversation with `session/load` and backfills that history into the app.
 * A picked context window is the exception: qodercli takes it only at startup, so
 * picking another one restarts qodercli and continues the conversation with `session/load`.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AvailableCommand, SessionNotification } from '@agentclientprotocol/sdk';
import { isPermissionModeForAgent } from 'happy-wire';

import { ApiClient } from '@/api/api';
import { IdleSubprocessController } from '@/utils/idleSubprocessStop';
import { IdleSessionHibernateController, registerInPlaceRestartRpc } from '@/utils/idleSessionHibernate';
import { captureHibernationExtraEnv, isWakeInPlace, resolveSessionTag, takeWakeEffort, takeWakeModelMode } from '@/daemon/hibernatedSessions';
import { readInitialPermissionModeEnv } from '@/cli/subsession';
import { logger } from '@/ui/logger';
import { isDebug } from '@/utils/env';
import { Credentials, readSettings } from '@/persistence';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { initialMachineMetadata } from '@/daemon/machineMetadata';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { createMcpContext } from '@/agent/mcp';
import { inlinePreviewHtmlFileArgs } from '@/utils/previewHtmlFile';
import { MessageBuffer } from '@/ui/ink/messageBuffer';
import { notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { stopCaffeinate } from '@/utils/caffeinate';
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { ApiSessionClient } from '@/api/apiSession';
import { parseClear, parseCompact } from '@/parsers/specialCommands';
import { addBuiltinSlashCommands, expandBuiltinSlashCommand, syncBuiltinCommands } from '@/commands/builtinCommands';
import { enrichAcpCommands } from '@/commands/acpCommandMetadata';
import { syncOrchestratorAssets } from '@/orchestrator/skillSync';
import type { AcpBackend, AcpElicitationRequest, AcpElicitationResponse } from '@/agent/acp/AcpBackend';
import type { AgentMessage } from '@/agent';
import { handleConfigMetadataEvent } from '@/agent/acp/sessionUpdateHandlers';
import { extractConfigOptionsFromPayload } from '@/agent/acp/sessionConfigMetadata';
import { createQoderBackend, type QoderLaunch } from '@/agent/factories/qoder';
import type { ImageContent, PermissionMode } from '@/api/types';
import { stageAndAppendImagesToPrompt } from '@/utils/stageImages';
import { getFirstTurnInstruction } from '@/orchestrator/firstTurnInstruction';
import { parseOptionsFromText } from '@/gemini/utils/optionsParser';
import { HAPPY_TOOLS_APPROVED_WITHOUT_ASKING, QoderPermissionHandler } from '@/qoder/utils/permissionHandler';
import { buildAcpBackfillMessages } from '@/agent/acp/backfill';
import {
  composeAcpSystemPrompt,
  planAcpSystemPromptRestart,
  resolveAppendSystemPromptUpdate,
  takeSpawnAppendSystemPrompt,
} from '@/agent/acp/sessionInstructions';
import { qoderTranscriptStore } from '@/qoder/transcripts';
import { QoderSteering } from '@/qoder/steering';
import { readQoderContextUsage } from '@/qoder/contextUsage';
import {
  ensureQoderCompactCommand,
  isQoderCompactNoopText,
  isQoderUpstreamInteractiveUiCompactError,
  parseQoderCompactCommand,
  readLatestQoderCompactBoundaryUuid,
  readQoderCompactionsAfter,
  rewriteQoderCompactErrorText,
  type QoderCompactionsResult,
} from '@/qoder/compaction';
import { qoderPlanTodos } from '@/qoder/planTodos';
import { QODER_ASK_USER_QUESTION, qoderAskUserQuestionCallId, qoderElicitationAnswer, qoderQuestionsFromInput, qoderQuestionsFromSchema, type QoderQuestion } from '@/qoder/askUserQuestion';
import {
  QODER_BUILD_ENV,
  QODER_RESUME_SESSION_ID_ENV,
  isQoderAuthError,
  qoderAuthErrorMessage,
  qoderBuildOf,
  resolveQoderCommand,
  type QoderBuild,
} from '@/qoder/constants';
import { createUnsupportedUsageController, registerSessionUsageHandler } from '@/accountUsage';

type QoderMode = {
  permissionMode: PermissionMode;
  /** Qoder model id; null means the account default reported by qodercli. */
  model: string | null;
  /** Reasoning effort; null means the one qodercli picks for the model. */
  effort: string | null;
  /** Context window in tokens; null means the one qodercli picks (the model's default, or a restored session's). */
  contextWindow: number | null;
  appendSystemPrompt?: string;
  originalUserMessage: string;
  images?: ImageContent[];
};

const INTERRUPTED_MESSAGE = '[Request interrupted by user]';
/** How long qodercli stays idle before a turn it ran on its own counts as over. */
const BACKGROUND_TURN_QUIET_MS = 5000;
/** What qodercli sends while it works on a turn. */
const BACKGROUND_TURN_ACTIVITY = new Set<AgentMessage['type']>(['model-output', 'tool-call', 'tool-result', 'permission-request']);
/** Whether Qoder is in plan mode once each plan tool succeeds; a rejected ExitPlanMode keeps it planning. */
const PLAN_MODE_AFTER_TOOL: Record<string, boolean> = { EnterPlanMode: true, ExitPlanMode: false };

export async function runQoder(opts: {
  credentials: Credentials;
  startedBy?: 'daemon' | 'terminal';
  qoderBuild?: QoderBuild;
}): Promise<void> {
  if (opts.qoderBuild) {
    process.env[QODER_BUILD_ENV] = opts.qoderBuild;
  }
  const wakingInPlace = isWakeInPlace();
  const sessionTag = resolveSessionTag();
  const qoderCommand = resolveQoderCommand();
  connectionState.setBackend('Qoder');

  const api = await ApiClient.create(opts.credentials);

  const settings = await readSettings();
  const machineId = settings?.machineId;
  if (!machineId) {
    logger.debug('[Qoder] No machine ID found in settings');
    process.exit(1);
  }
  await api.getOrCreateMachine({ machineId, metadata: initialMachineMetadata });

  //
  // Happy session
  //

  // A resumed session's history is backfilled into the app once qodercli has restored it
  const resumeSessionId = process.env[QODER_RESUME_SESSION_ID_ENV]?.trim() || undefined;
  const { state, metadata } = createSessionMetadata({ flavor: 'qoder', machineId, startedBy: opts.startedBy, historyBackfill: !!resumeSessionId && !wakingInPlace });
  // The build actually started, so copying or resuming the session reaches the same Qoder
  metadata.qoderBuild = qoderBuildOf(qoderCommand);
  const response = await api.getOrCreateSession({ tag: sessionTag, metadata, state });

  let session: ApiSessionClient;
  let permissionHandler: QoderPermissionHandler | undefined;
  let isProcessingMessage = false;
  let pendingSessionSwap: ApiSessionClient | null = null;

  const adoptSession = (next: ApiSessionClient) => {
    session = next;
    permissionHandler?.updateSession(next);
    next.updateCapabilities((capabilities) => ({
      ...addBuiltinSlashCommands(capabilities),
      canSteer: true,
      supportsAccountUsage: false,
      accountUsageMode: 'unsupported',
      supportsSideQuestion: false,
    }));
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
    logger.debug('[Qoder] Reported session to daemon', result);
  }

  //
  // Incoming user messages
  //

  const messageQueue = new MessageQueue2<QoderMode>((mode) => hashObject({
    permissionMode: mode.permissionMode,
    model: mode.model,
    effort: mode.effort,
    contextWindow: mode.contextWindow,
    appendSystemPrompt: mode.appendSystemPrompt,
  }));

  const initialPermModeRaw = readInitialPermissionModeEnv() ?? session.getMetadataSnapshot()?.permissionMode ?? undefined;
  let desiredPermissionMode: PermissionMode =
    initialPermModeRaw && isPermissionModeForAgent('qoder', initialPermModeRaw)
      ? initialPermModeRaw
      : 'default';
  let desiredModel: string | null = takeWakeModelMode();
  let desiredEffort: string | null = takeWakeEffort();
  let desiredContextWindow: number | null = null;
  let desiredAppendSystemPrompt = takeSpawnAppendSystemPrompt();
  const firstTurnInstruction = getFirstTurnInstruction(process.env, {
    includeChatTitle: !(pinInitialTitle || session.isTitlePinned),
  });

  session.onUserMessage((message, hooks) => {
    const requestedMode = message.meta?.permissionMode;
    if (requestedMode && isPermissionModeForAgent('qoder', requestedMode)) {
      desiredPermissionMode = requestedMode;
    }
    if (message.meta && 'model' in message.meta) {
      desiredModel = message.meta.model && message.meta.model !== 'default' ? message.meta.model : null;
      desiredEffort = message.meta.reasoningEffort || null;
      desiredContextWindow = message.meta.contextWindow ?? null;
    }
    desiredAppendSystemPrompt = resolveAppendSystemPromptUpdate(desiredAppendSystemPrompt, message.meta);

    const originalUserMessage = message.content.text;
    const images = message.content.type === 'mixed' && 'images' in message.content ? message.content.images : [];
    const prompt = expandBuiltinSlashCommand(originalUserMessage)?.prompt ?? originalUserMessage;

    const queueMode = {
      permissionMode: desiredPermissionMode,
      model: desiredModel,
      effort: desiredEffort,
      contextWindow: desiredContextWindow,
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
  let displayedModel = 'auto';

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
      api.push().sendCompletionToAllDevices("It's ready!", 'Qoder is waiting for your command', { sessionId: session.sessionId });
    } catch (pushError) {
      logger.debug('[Qoder] Failed to send ready push', pushError);
    }
    session.flush().finally(() => {
      session.updateAgentState((current) => ({ ...current, taskCompleted: Date.now() }));
    });
  };

  const sendAgentText = (text: string) => {
    messageBuffer.addMessage(text, 'status');
    session.sendAgentMessage('qoder', { type: 'message', message: text });
  };

  //
  // Qoder backend
  //

  const mcp = await createMcpContext(session);
  const mcpServers = mcp.configForHttp();
  // qodercli writes its plan to a file under <config>/plans and gives ExitPlanMode no
  // arguments; the file is known from the write, or from the permission request that
  // names it. The app's plan card reads the plan from `plan`.
  const plansDir = join(qoderTranscriptStore().configDir, 'plans');
  let planFile: string | null = null;
  const withPlan = (toolName: string, input: Record<string, unknown>): Record<string, unknown> => {
    if (toolName !== 'ExitPlanMode' || !planFile) return input;
    try {
      return { ...input, plan: readFileSync(planFile, 'utf8') };
    } catch (error) {
      logger.debug(`[Qoder] Cannot read plan file ${planFile}`, error);
      return input;
    }
  };
  permissionHandler = new QoderPermissionHandler(session, api.push(), withPlan);
  permissionHandler.setPermissionMode(desiredPermissionMode);

  // AskUserQuestion: the questions of each call in flight, taken from its tool call, and the
  // answers given, which its result carries to the app's question card (keyed by question text).
  const askedQuestions = new Map<string, QoderQuestion[]>();
  const givenAnswers = new Map<string, Record<string, string>>();
  // Other elicitations (an MCP server asking for input) are cancelled, as before Happy took them.
  const answerQuestions = async (request: AcpElicitationRequest): Promise<AcpElicitationResponse> => {
    const callId = qoderAskUserQuestionCallId(request);
    if (!callId) return { action: 'cancel' };
    const questions = askedQuestions.get(callId) ?? qoderQuestionsFromSchema(request);
    askedQuestions.delete(callId);
    const result = await permissionHandler!.handleToolCall(callId, QODER_ASK_USER_QUESTION, { questions });
    if (result.decision !== 'approved' && result.decision !== 'approved_for_session') {
      return { action: result.decision === 'abort' ? 'cancel' : 'decline' };
    }
    givenAnswers.set(callId, result.answers ?? {});
    return qoderElicitationAnswer(questions, result.answers ?? {});
  };

  // Typed through a cast: TS would otherwise narrow it to null, since only closures assign it.
  let qoderBackend = null as AcpBackend | null;
  // The native system prompt currently applied to `qoderBackend`, and whether its session has history to resume.
  let appliedSystemPrompt: string | undefined;
  let hasSessionHistory = false;
  // Values qodercli last reported for its `mode`, `model` and effort config options.
  let appliedMode: string | null = null;
  let appliedModel: string | null = null;
  let appliedEffort: string | null = null;
  // The model a fresh qodercli session starts with, used when the app asks for the default.
  let defaultModel: string | null = null;
  // The model and context window the running qodercli was started with.
  let launched: QoderLaunch = { model: null, contextWindow: null };
  // Plan mode stands apart from qodercli's permission mode and is reported by neither, so the
  // plan tools that succeed mark it: calls of them in flight, with the plan mode each leads to.
  const planToolCalls = new Map<string, boolean>();

  let accumulatedResponse = '';
  let accumulatedThinking = '';
  let turnResponseText = '';
  let abortRequested = false;
  let abortFeedbackSent = false;
  let taskStartedSent = false;
  let lastPlanSignature: string | null = null;
  let compacting = false;
  let currentTurnIsCompact = false;
  let lastReportedCompactBoundaryUuid: string | null = null;
  // A turn qodercli runs on its own, outside any prompt, to answer a background-task notification.
  let backgroundTurn = false;
  let backgroundTurnEndTimer: NodeJS.Timeout | undefined;

  const sendAbortFeedback = () => {
    if (abortFeedbackSent) return;
    abortFeedbackSent = true;
    sendAgentText(INTERRUPTED_MESSAGE);
    session.sendAgentMessage('qoder', { type: 'turn_aborted', id: randomUUID() });
  };

  /**
   * Sends the reasoning streamed so far as one message. qodercli streams it a token or so
   * per chunk, and a message per chunk would flood the session with tens of thousands.
   */
  const flushThinking = () => {
    if (accumulatedThinking.trim()) session.sendAgentMessage('qoder', { type: 'thinking', text: accumulatedThinking });
    accumulatedThinking = '';
  };

  /** Sends the text streamed so far as one message, so text and tool calls keep their order. */
  const flushResponse = () => {
    flushThinking();
    if (!accumulatedResponse.trim()) {
      accumulatedResponse = '';
      return;
    }
    let responseText = accumulatedResponse;
    if (currentTurnIsCompact && isQoderUpstreamInteractiveUiCompactError(responseText)) {
      responseText = rewriteQoderCompactErrorText(responseText);
      messageBuffer.removeLastMessage('assistant');
      messageBuffer.addMessage(responseText, 'status');
    }
    const { text, options, rawOptionsXml } = parseOptionsFromText(responseText);
    // The app reads <options> from the message text itself.
    session.sendAgentMessage('qoder', { type: 'message', message: options.length > 0 ? text + rawOptionsXml : text });
    accumulatedResponse = '';
  };

  /** Tells the app how full qodercli's context window is after the latest request. */
  const sendContextUsage = async (): Promise<boolean> => {
    const sessionId = qoderBackend?.getSessionId();
    if (!sessionId) return false;
    try {
      const usage = await readQoderContextUsage(sessionId);
      if (usage) {
        session.sendAgentMessage('qoder', { type: 'token_count', context_used_tokens: usage.usedTokens, context_window_size: usage.windowSize, id: randomUUID() });
        return true;
      }
    } catch (error) {
      logger.debug('[Qoder] Cannot read context usage', error);
    }
    return false;
  };

  const describeError = (error: unknown): string => {
    const detail = error instanceof Error
      ? [error.message, JSON.stringify((error as { data?: unknown }).data ?? '')].join(' ')
      : JSON.stringify(error);
    if (currentTurnIsCompact && isQoderUpstreamInteractiveUiCompactError(detail)) {
      return rewriteQoderCompactErrorText(detail);
    }
    if (isQoderAuthError(detail)) return qoderAuthErrorMessage(qoderCommand);
    if (detail.includes('ENOENT')) {
      return `Qoder CLI (${qoderCommand}) was not found. Install it with \`curl -fsSL https://qoder.com/install | bash\` (China: \`curl -fsSL https://qoder.com.cn/install | bash\`), then start the session again.`;
    }
    return error instanceof Error ? error.message : detail;
  };

  /**
   * qodercli marks no end to a turn of its own: it ends once it has stayed idle for
   * BACKGROUND_TURN_QUIET_MS, as a pause between its text and its next tool call is shorter.
   */
  const trackBackgroundTurn = (msg: AgentMessage) => {
    clearTimeout(backgroundTurnEndTimer);
    if (isProcessingMessage) return;
    const idle = msg.type === 'status' && msg.status === 'idle';
    const active = BACKGROUND_TURN_ACTIVITY.has(msg.type) || (msg.type === 'event' && msg.name === 'thinking') || (msg.type === 'status' && msg.status === 'running');
    if (active && !backgroundTurn) {
      backgroundTurn = true;
      setThinking(true);
      session.sendAgentMessage('qoder', { type: 'task_started', id: randomUUID() });
    }
    if (!idle || !backgroundTurn) return;
    backgroundTurnEndTimer = setTimeout(() => {
      if (isProcessingMessage) return;
      backgroundTurn = false;
      void sendContextUsage().finally(() => {
        session.sendAgentMessage('qoder', { type: 'task_complete', id: randomUUID() });
        setThinking(false);
        sendReady();
      });
    }, BACKGROUND_TURN_QUIET_MS);
  };

  const handleBackendMessage = (msg: AgentMessage) => {
    trackBackgroundTurn(msg);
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
        turnResponseText += msg.textDelta;
        break;

      case 'status':
        // Errors are reported once, by the prompt or startup that failed.
        logger.debug(`[Qoder] Status: ${msg.status}`, msg.detail);
        if (msg.status === 'running' && !taskStartedSent) {
          taskStartedSent = true;
          session.sendAgentMessage('qoder', { type: 'task_started', id: randomUUID() });
          messageBuffer.addMessage('Thinking...', 'system');
        }
        // qodercli answers its background-task notifications in turns of its own, outside any
        // prompt: nothing ends them but the idle after their last chunk, so their text goes then,
        // before the next prompt clears it.
        if (msg.status === 'idle' && !isProcessingMessage) flushResponse();
        break;

      case 'tool-call': {
        flushResponse();
        const filePath = msg.args?.file_path;
        if (typeof filePath === 'string' && dirname(filePath) === plansDir) planFile = filePath;
        if (msg.toolName in PLAN_MODE_AFTER_TOOL) planToolCalls.set(msg.callId, PLAN_MODE_AFTER_TOOL[msg.toolName]);
        const questions = msg.toolName === QODER_ASK_USER_QUESTION ? qoderQuestionsFromInput(msg.args) : null;
        if (questions) askedQuestions.set(msg.callId, questions);
        const input = withPlan(msg.toolName, inlinePreviewHtmlFileArgs(msg.toolName, msg.args) ?? {});
        messageBuffer.addMessage(`Executing: ${msg.toolName} ${JSON.stringify(msg.args ?? {}).substring(0, 100)}`, 'tool');
        session.sendAgentMessage('qoder', { type: 'tool-call', name: msg.toolName, callId: msg.callId, input, id: randomUUID() });
        break;
      }

      case 'tool-result': {
        // ACP returns [{ type: 'content', content: {...} }]; the app reads { content: [...] }.
        const result = msg.result;
        const answers = givenAnswers.get(msg.callId);
        givenAnswers.delete(msg.callId);
        const output = answers ? { answers } : Array.isArray(result) && result.length > 0 && result.every((item) => item?.type === 'content' && item?.content)
          ? { content: result.map((item) => item.content) }
          : result;
        messageBuffer.addMessage(`Result: ${JSON.stringify(result ?? '').substring(0, 200)}`, 'result');
        const inPlanMode = planToolCalls.get(msg.callId);
        planToolCalls.delete(msg.callId);
        if (inPlanMode !== undefined && !(result as { error?: unknown } | null)?.error) {
          session.updateMetadata((current) => ({ ...current, inPlanMode }));
          // An approved plan leaves Qoder in one of the few modes ExitPlanMode offers (none is auto),
          // reported before this result; the mode chosen in the app takes over again.
          if (!inPlanMode && qoderBackend) void applyPermissionMode(qoderBackend, desiredPermissionMode);
        }
        session.sendAgentMessage('qoder', { type: 'tool-result', callId: msg.callId, output, id: randomUUID() });
        break;
      }

      case 'fs-edit':
        messageBuffer.addMessage(`File edit: ${msg.description}`, 'tool');
        session.sendAgentMessage('qoder', { type: 'file-edit', description: msg.description, filePath: msg.path || 'unknown', id: randomUUID() });
        break;

      case 'permission-request': {
        const payload = (msg.payload ?? {}) as { toolName?: string; toolCall?: { content?: { content?: { text?: string } }[] } };
        // ExitPlanMode's request reads "Plan file: <path>"; the permission handler, asked next, shows that plan.
        const requestText = (payload.toolCall?.content ?? []).map((item) => item?.content?.text ?? '').join('\n');
        planFile = requestText.match(/^Plan file: (.+)$/m)?.[1] ?? planFile;
        // Happy's own tools are approved without asking; their tool call alone is shown.
        if (HAPPY_TOOLS_APPROVED_WITHOUT_ASKING.includes(payload.toolName ?? '')) break;
        session.sendAgentMessage('qoder', {
          type: 'permission-request',
          permissionId: msg.id,
          toolName: payload.toolName || msg.reason || 'unknown',
          description: msg.reason || payload.toolName || '',
          options: payload,
        });
        break;
      }

      case 'event': {
        if (msg.name === 'plan') {
          const todos = qoderPlanTodos(msg.payload);
          if (todos) {
            const signature = JSON.stringify(todos);
            if (signature !== lastPlanSignature) {
              lastPlanSignature = signature;
              flushResponse();
              const callId = `qoder-plan-${randomUUID()}`;
              session.sendAgentMessage('qoder', { type: 'tool-call', name: 'TodoWrite', callId, input: { todos }, id: randomUUID() });
              session.sendAgentMessage('qoder', { type: 'tool-result', callId, output: { newTodos: todos }, id: randomUUID() });
            }
          }
          break;
        }
        if (msg.name === 'config_options_update') {
          const configOptions = extractConfigOptionsFromPayload(msg.payload) ?? [];
          const current = (category: string) => configOptions.find((option) => option.type === 'select' && option.category === category)?.currentValue ?? null;
          appliedMode = current('mode') ?? appliedMode;
          appliedModel = current('model') ?? appliedModel;
          appliedEffort = current('thought_level');
          displayedModel = appliedModel ?? displayedModel;
          messageBuffer.addMessage(`[MODEL:${displayedModel}]`, 'system');
        }
        const configEventPayload = msg.name === 'available_commands' && Array.isArray(msg.payload)
          ? ensureQoderCompactCommand(msg.payload as AvailableCommand[])
          : msg.payload;
        if (handleConfigMetadataEvent(msg.name, configEventPayload, session.updateMetadata.bind(session), session.updateCapabilities.bind(session), {
          enrichCommands: (commands) => enrichAcpCommands(commands, {
            agent: 'qoder',
            cwd: process.cwd(),
            qoderBuild: metadata.qoderBuild,
          }),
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

  /**
   * Starts qodercli and its ACP session, restoring `resumeSessionId` when given.
   * Returns the history qodercli replayed while restoring.
   */
  const startBackend = async (
    resumeSessionId?: string,
    launch: QoderLaunch = { model: null, contextWindow: null },
    appendSystemPrompt: string | null | undefined = desiredAppendSystemPrompt,
  ): Promise<SessionNotification['update'][]> => {
    const replayed: SessionNotification['update'][] = [];
    const systemPrompt = composeAcpSystemPrompt({
      appendSystemPrompt,
      firstTurnInstruction,
    });
    const backend = createQoderBackend({
      cwd: process.cwd(),
      mcpServers,
      permissionHandler,
      systemPrompt,
      resumeSessionId,
      launch,
      onReplayedUpdate: (update) => replayed.push(update),
      onElicitation: answerQuestions,
    });
    backend.onMessage(handleBackendMessage);
    appliedMode = null;
    appliedModel = null;
    appliedSystemPrompt = undefined;
    try {
      await backend.startSession();
    } catch (error) {
      await backend.dispose();
      throw error;
    }
    qoderBackend = backend;
    appliedSystemPrompt = systemPrompt;
    launched = launch;
    // Started on a given model, qodercli reports that one rather than the account's default.
    defaultModel = launch.model ? defaultModel : appliedModel;
    const qoderSessionId = backend.getSessionId() ?? undefined;
    session.updateMetadata((current) => ({ ...current, qoderSessionId }));
    lastReportedCompactBoundaryUuid = qoderSessionId
      ? await readLatestQoderCompactBoundaryUuid(qoderSessionId, metadata.qoderBuild).catch((error) => {
          logger.debug('[Qoder] Cannot read latest compact boundary', error);
          return null;
        })
      : null;
    logger.debug('[Qoder] Session started', { qoderSessionId, resumeSessionId, launch, appliedMode, appliedModel, hasSystemPrompt: Boolean(systemPrompt) });
    return replayed;
  };

  const applyPermissionMode = async (backend: AcpBackend, mode: PermissionMode) => {
    permissionHandler?.setPermissionMode(mode);
    if (appliedMode === mode) return;
    const applied = await backend.setSessionConfigOption('mode', mode);
    logger.debug(`[Qoder] Set mode ${mode}: ${applied}`);
  };

  const handleAbort = async () => {
    logger.debug('[Qoder] Abort requested');
    abortRequested = true;
    setThinking(false);
    messageQueue.reset();
    const sessionId = qoderBackend?.getSessionId();
    if (qoderBackend && sessionId) {
      await qoderBackend.cancel(sessionId).catch((error) => logger.debug('[Qoder] Cancel failed', error));
    }
  };

  const handleKillSession = async () => {
    logger.debug('[Qoder] Kill session requested');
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
      await qoderBackend?.dispose();
      process.exit(0);
    } catch (error) {
      logger.debug('[Qoder] Error during session termination', error);
      process.exit(1);
    }
  };

  // Queued messages steered into the turn: taken while its prompt runs, once it has been sent
  let steerable = false;
  const steering = new QoderSteering({
    sessionId: () => qoderBackend?.getSessionId() ?? null,
    report: (pendingId, outcome) => {
      // On the wall after what Qoder wrote before taking it in
      flushResponse();
      session.reportPendingSteer(pendingId, outcome);
    },
    cancelled: () => abortRequested,
  });
  session.onPendingSteer(async (message, pendingId) => {
    const text = message.content.text;
    // Commands act on the session rather than talk to Qoder: they wait for their turn in the queue
    if (text.trimStart().startsWith('/')) return { accepted: false, reason: 'command' };
    if (compacting) return { accepted: false, reason: 'compacting' };
    const images = message.content.type === 'mixed' && 'images' in message.content ? message.content.images : undefined;
    const promptForSteer = await stageAndAppendImagesToPrompt(process.cwd(), text, images);
    const backend = qoderBackend;
    const sessionId = backend?.getSessionId();
    if (!steerable || compacting || abortRequested || !backend || !sessionId) {
      return { accepted: false, reason: compacting ? 'compacting' : 'not_running' };
    }
    await steering.add(pendingId, text, () => backend.sendPrompt(sessionId, promptForSteer));
    messageBuffer.addMessage(text, 'user');
    return { accepted: true };
  });

  session.rpcHandlerManager.registerHandler('abort', handleAbort);
  registerKillSessionHandler(session, handleKillSession);
  registerSessionUsageHandler(
    session.rpcHandlerManager,
    createUnsupportedUsageController(
      'qoder',
      'Qoder does not expose a native account quota API over ACP.',
    ),
  );
  session.rpcHandlerManager.registerHandler<{ mode?: PermissionMode }, boolean>('permission-mode-changed', async (payload) => {
    const mode = payload?.mode;
    if (!mode || !isPermissionModeForAgent('qoder', mode)) {
      logger.debug('[Qoder] Invalid permission mode via rpc', { mode });
      return false;
    }
    desiredPermissionMode = mode;
    permissionHandler?.setPermissionMode(mode);
    if (qoderBackend) await applyPermissionMode(qoderBackend, mode);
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
      agentLabel: 'Qoder Agent',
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
  // Start qodercli up front so the app gets the account's models right away and a
  // resumed session shows its history before the first new message. Only a resume
  // reports thinking: the server queues messages sent meanwhile until its history is
  // in. A new session takes the first message at once and the main loop waits here.
  // When waking a hibernated session in place, defer spawning the heavy inner `qodercli`
  // subprocess until the first real user message arrives (metadata/models/history are intact).
  //

  let idleResumeSessionId: string | undefined = wakingInPlace ? resumeSessionId : undefined;
  if (!wakingInPlace) {
    try {
      setThinking(!!resumeSessionId);
      const replayed = await startBackend(resumeSessionId);
      const restored = !!resumeSessionId && qoderBackend!.getSessionId() === resumeSessionId;
      if (restored) {
        hasSessionHistory = true;
        for (let i = 0; i < 150 && !session.isConnected(); i++) {
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        await session.sendBackfillBatch(buildAcpBackfillMessages(replayed, resumeSessionId, 'qoder'), 'replace');
        await sendContextUsage();
        messageBuffer.addMessage('Resumed previous Qoder conversation', 'status');
      } else if (resumeSessionId) {
        sendAgentText('The previous Qoder conversation could not be restored, so this session starts fresh.');
      }
    } catch (error) {
      logger.debug('[Qoder] Failed to start qodercli', error);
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
    if (resumeSessionId) {
      hasSessionHistory = true;
    }
    logger.debug('[Qoder] Waking in place: deferring qodercli subprocess startup until first message', {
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
      Boolean(qoderBackend?.getSessionId() ?? idleResumeSessionId),
    canRestartInPlace: () =>
      !shouldExit &&
      !isProcessingMessage &&
      messageQueue.size() === 0,
    buildSnapshot: () => {
      const nativeSessionId = qoderBackend?.getSessionId() ?? idleResumeSessionId;
      const resolvedQoderBuild = opts.qoderBuild ?? metadata.qoderBuild;
      const resolvedModelMode = desiredModel ?? displayedModel ?? undefined;
      return {
        version: 1,
        sessionId: session.sessionId,
        sessionTag,
        ...(session.getEncryptionKeyBase64() ? { encryptionKeyBase64: session.getEncryptionKeyBase64() } : {}),
        agent: 'qoder',
        ...(resolvedQoderBuild ? { qoderBuild: resolvedQoderBuild } : {}),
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
      if (qoderBackend) {
        const live = qoderBackend;
        qoderBackend = null;
        await live.dispose().catch(() => {});
      }
      process.exit(0);
    },
    onLog: (m) => logger.debug(`[Qoder] ${m}`),
  });
  registerInPlaceRestartRpc(session.rpcHandlerManager, idleHibernate);
  const idleSubprocess = new IdleSubprocessController({
    isEnabled: async () => (await session.getRuntimeFeatureFlags()).idleSubprocessStopEnabled,
    canStop: () =>
      !shouldExit &&
      !isProcessingMessage &&
      messageQueue.size() === 0 &&
      qoderBackend !== null &&
      Boolean(qoderBackend.getSessionId()),
    onIdleStop: async () => {
      const live = qoderBackend;
      if (!live) return;
      const sid = live.getSessionId();
      if (!sid) return;
      idleResumeSessionId = sid;
      qoderBackend = null;
      appliedSystemPrompt = undefined;
      await live.dispose();
    },
    onAfterIdle: () => {
      idleHibernate.arm();
    },
    onLog: (m) => logger.debug(`[Qoder] ${m}`),
  });

  // Arm idle timers immediately on startup/wake so sessions woken without receiving a
  // chat message (e.g. via a non-chat RPC) still release/hibernate once idle.
  if (!shouldExit && messageQueue.size() === 0) {
    idleSubprocess.arm();
  }

  try {
    while (!shouldExit) {
      const batch = await messageQueue.waitForMessagesAndGetAsString();
      // An abort resets the queue, which wakes this wait without a batch.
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
        await qoderBackend?.dispose();
        qoderBackend = null;
        idleResumeSessionId = undefined;
        appliedSystemPrompt = undefined;
        hasSessionHistory = false;
        lastReportedCompactBoundaryUuid = null;
        permissionHandler.reset();
        lastPlanSignature = null;
        sendReady();
        continue;
      }

      messageBuffer.addMessage(batch.mode.originalUserMessage, 'user');
      const isCompactCommand = parseQoderCompactCommand(batch.message).isCompact;
      if (isCompactCommand) {
        messageBuffer.addMessage('Compaction started', 'status');
        session.sendSessionEvent({ type: 'message', message: 'Compaction started' });
      }
      isProcessingMessage = true;
      compacting = isCompactCommand;
      currentTurnIsCompact = isCompactCommand;
      abortRequested = false;
      abortFeedbackSent = false;
      taskStartedSent = false;
      // A turn qodercli ran on its own ends where this prompt starts; the prompt reports its own end.
      backgroundTurn = false;
      clearTimeout(backgroundTurnEndTimer);
      accumulatedResponse = '';
      accumulatedThinking = '';
      turnResponseText = '';
      let turnFailed = false;
      setThinking(true);

      try {
        const model = batch.mode.model ?? defaultModel;
        const { contextWindow } = batch.mode;
        // A picked context window starts qodercli together with its model: switching models over ACP would reset it.
        const launch: QoderLaunch = { model: contextWindow ? model : null, contextWindow };
        const targetSystemPrompt = composeAcpSystemPrompt({
          appendSystemPrompt: batch.mode.appendSystemPrompt,
          firstTurnInstruction,
        });
        const previousBackend = qoderBackend;
        const needsContextWindowRestart = Boolean(
          previousBackend && contextWindow && (contextWindow !== launched.contextWindow || (!!model && model !== appliedModel)),
        );
        const systemPromptRestart = planAcpSystemPromptRestart({
          hasBackend: Boolean(previousBackend),
          appliedSystemPrompt,
          targetSystemPrompt,
          hasSessionHistory,
          currentSessionId: previousBackend?.getSessionId(),
        });
        if (previousBackend && (needsContextWindowRestart || systemPromptRestart.shouldRestart)) {
          const previousSessionId = hasSessionHistory ? (previousBackend.getSessionId() ?? undefined) : undefined;
          logger.debug('[Qoder] Restarting qodercli', {
            reason: needsContextWindowRestart && systemPromptRestart.shouldRestart
              ? 'context-window+system-prompt'
              : needsContextWindowRestart
                ? 'context-window'
                : 'system-prompt',
            from: launched,
            to: launch,
            hasSessionHistory,
            resumeSessionId: previousSessionId,
          });
          qoderBackend = null;
          appliedSystemPrompt = undefined;
          await previousBackend.dispose();
          await startBackend(previousSessionId, launch, batch.mode.appendSystemPrompt);
          if (previousSessionId && qoderBackend!.getSessionId() !== previousSessionId) {
            hasSessionHistory = false;
            sendAgentText(
              needsContextWindowRestart
                ? 'The Qoder conversation could not be continued with the new context window, so it starts fresh.'
                : 'The Qoder conversation could not be continued with the updated system prompt, so it starts fresh.',
            );
          }
        }
        if (!qoderBackend) {
          const resumeAfterIdle = idleResumeSessionId;
          await startBackend(resumeAfterIdle, launch, batch.mode.appendSystemPrompt);
          idleResumeSessionId = undefined;
        }
        const backend = qoderBackend!;
        await applyPermissionMode(backend, batch.mode.permissionMode);
        if (model && model !== appliedModel) {
          const applied = await backend.setSessionConfigOption('model', model);
          logger.debug(`[Qoder] Set model ${model}: ${applied}`);
        }
        // Switching models resets the effort to the model's own default, so this follows the model.
        if (batch.mode.effort && batch.mode.effort !== appliedEffort) {
          const applied = await backend.setSessionConfigOption('reasoning_effort', batch.mode.effort);
          logger.debug(`[Qoder] Set effort ${batch.mode.effort}: ${applied}`);
        }

        const promptToSend = await stageAndAppendImagesToPrompt(process.cwd(), batch.message, batch.mode.images);
        steerable = !isCompactCommand;
        hasSessionHistory = true;
        await backend.sendPrompt(backend.getSessionId()!, promptToSend);
        // The ACP SDK dispatches notifications without awaiting them, so the last
        // chunks of the turn can still be queued when the prompt response resolves.
        await new Promise((resolve) => setImmediate(resolve));
      } catch (error) {
        turnFailed = true;
        logger.debug('[Qoder] Turn failed', error);
        flushResponse();
        if (!abortRequested) sendAgentText(describeError(error));
      } finally {
        // Steered messages qodercli did not take into the turn run as turns of their own after it
        await steering.settle();
        steerable = false;
        compacting = false;
        permissionHandler.reset();

        const activeSessionId = qoderBackend?.getSessionId();
        let shouldResetContextUsage = false;
        let compactionFailed = false;
        let sawNewCompaction = false;
        if (activeSessionId) {
          const previousBoundaryUuid: string | null = lastReportedCompactBoundaryUuid;
          const compactionResult: QoderCompactionsResult = await readQoderCompactionsAfter(
            activeSessionId,
            previousBoundaryUuid,
            metadata.qoderBuild,
          ).catch((error): QoderCompactionsResult => {
            logger.debug('[Qoder] Cannot read compaction boundaries', error);
            return {
              compactions: [],
              lastBoundaryUuid: previousBoundaryUuid,
              hasAssistantResponseAfterLastBoundary: false,
            };
          });
          if (compactionResult.compactions.length > 0) {
            sawNewCompaction = true;
            lastReportedCompactBoundaryUuid = compactionResult.lastBoundaryUuid;
            if (!isCompactCommand) {
              messageBuffer.addMessage('Compaction started', 'status');
              session.sendSessionEvent({ type: 'message', message: 'Compaction started' });
            }
            for (const compaction of compactionResult.compactions) {
              session.sendCompactSummary(compaction.summary ?? 'Context compacted.');
            }
            messageBuffer.addMessage('Compaction completed', 'status');
            if (!compactionResult.hasAssistantResponseAfterLastBoundary) {
              shouldResetContextUsage = true;
            }
          } else if (isCompactCommand && !abortRequested) {
            const isNoop = !turnFailed && isQoderCompactNoopText(turnResponseText);
            if (!isNoop) {
              compactionFailed = true;
            }
          }
        } else if (isCompactCommand && !abortRequested) {
          compactionFailed = true;
        }

        flushResponse();
        currentTurnIsCompact = false;
        if (!shouldResetContextUsage) {
          const sentUsage = await sendContextUsage();
          if (sawNewCompaction && !sentUsage) {
            shouldResetContextUsage = true;
          }
        }
        if (abortRequested) {
          sendAbortFeedback();
        } else {
          session.sendAgentMessage('qoder', { type: 'task_complete', id: randomUUID() });
        }
        if (shouldResetContextUsage) {
          await session.flush();
          session.sendSessionEvent({ type: 'message', message: 'Compaction completed' });
        } else if (compactionFailed) {
          await session.flush();
          messageBuffer.addMessage('Compaction failed', 'status');
          session.sendSessionEvent({ type: 'message', message: 'Compaction failed' });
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
    logger.debug('[Qoder] Final cleanup');
    clearTimeout(backgroundTurnEndTimer);
    reconnectionHandle?.cancel();
    try {
      // The loop ended on its own (exit from the UI): the session ended, so the app must not list
      // it as disconnected and waiting to be resumed.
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
      logger.debug('[Qoder] Error while closing session', error);
    }
    await qoderBackend?.dispose();
    mcp.stop();
    if (hasTTY) {
      try { process.stdin.setRawMode(false); process.stdin.pause(); } catch { /* ignore */ }
    }
    clearInterval(keepAliveInterval);
    inkInstance?.unmount();
    messageBuffer.clear();
  }
}
