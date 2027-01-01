import { randomUUID } from "node:crypto";
import { Session } from "./session";
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { claudeRemote, type ClaudeSteer } from "./claudeRemote";
import { PermissionHandler } from "./utils/permissionHandler";
import { Future } from "@/utils/future";
import { cleanupStdinAfterInk } from "@/utils/terminalStdinCleanup";
import { Query, SDKAssistantMessage, SDKMessage, SDKResultMessage, SDKSystemMessage, SDKUserMessage } from "./sdk";
import type { SDKCommandInfo, SDKInitializeResult } from "./sdk/types";
import { hasClaudeSideQuestionCapability } from "./claudeSideQuestion";
import { formatClaudeMessageForInk } from "@/ui/messageFormatterInk";
import { isDebug } from "@/utils/env";
import { logger } from "@/ui/logger";
import { SDKToLogConverter } from "./utils/sdkToLogConverter";
import { PLAN_FAKE_REJECT } from "./sdk/prompts";
import { EnhancedMode } from "./loop";
import { RawJSONLines } from "@/claude/types";
import { OutgoingMessageQueue } from "./utils/OutgoingMessageQueue";
import { getToolName } from "./utils/getToolName";
import type { PermissionMode } from "@/api/types";
import type { QueueMessageContent } from "./runClaude";
import { buildClaudeSlashCommandMetadata } from "./utils/slashCommandMetadata";
import { enhancedModeRestartHash, withRunningContextWindow } from "./utils/enhancedModeHash";
import { isClaudeMode, toRunnableClaudeMode } from "./utils/permissionMode";
import { inlinePreviewHtmlFileArgs, previewHtmlFilePath } from "@/utils/previewHtmlFile";
import { ClaudeIdleCompactionController, ClaudePromptCacheClock } from "./utils/claudeIdleCompaction";
import { ClaudeTurnContextUsageTracker, resolveFallbackContextUsage } from "./utils/claudeContextUsage";
import { IdleSubprocessController } from "@/utils/idleSubprocessStop";
import { IdleSessionHibernateController, registerInPlaceRestartRpc } from "@/utils/idleSessionHibernate";
import { captureHibernationExtraEnv } from "@/daemon/hibernatedSessions";
import { stopCaffeinate } from "@/utils/caffeinate";

interface PermissionsField {
    date: number;
    result: 'approved' | 'denied';
    mode?: 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan';
    allowedTools?: string[];
}

export async function claudeRemoteLauncher(session: Session): Promise<'switch' | 'exit'> {
    logger.debug('[claudeRemoteLauncher] Starting remote launcher');

    // Check if we have a TTY for UI rendering
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    logger.debug(`[claudeRemoteLauncher] TTY available: ${hasTTY}`);

    // Configure terminal
    let messageBuffer = new MessageBuffer();
    let inkInstance: any = null;

    if (hasTTY) {
        const [{ render }, ReactModule, { RemoteModeDisplay }] = await Promise.all([
            import("ink"),
            import("react"),
            import("@/ui/ink/RemoteModeDisplay"),
        ]);
        const React = ReactModule.default;
        console.clear();
        inkInstance = render(React.createElement(RemoteModeDisplay, {
            messageBuffer,
            logPath: isDebug() ? session.logPath : undefined,
            onExit: async () => {
                // Exit the entire client
                logger.debug('[remote]: Exiting client via Ctrl-C');
                if (!exitReason) {
                    exitReason = 'exit';
                }
                await abort();
            },
            onSwitchToLocal: () => {
                // Switch to local mode
                logger.debug('[remote]: Switching to local mode via double space');
                doSwitch();
            }
        }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    }

    // Handle abort
    let exitReason: 'switch' | 'exit' | null = null;
    let abortController: AbortController | null = null;
    let abortFuture: Future<void> | null = null;
    let currentQuery: Query | null = null;
    let lastProviderTitle: string | null = null;

    const handleExternalTitleChanged = (event: { title?: string }) => {
        const title = event?.title?.trim();
        if (!title || title === lastProviderTitle) return;
        if (!currentQuery || !session.sessionId) return;
        const query = currentQuery;
        const claudeSessionId = session.sessionId;
        void applyLiveControl(query.renameSession(title, claudeSessionId), 'renameSession').then((ok) => {
            if (ok) {
                lastProviderTitle = title;
            }
        });
    };
    session.client.on('title-changed', handleExternalTitleChanged);

    /**
     * Run a control request (interrupt / set_model / set_permission_mode) against the live subprocess.
     * Resolves true only when the subprocess confirmed it within 3s; every failure is logged.
     * A mode change the subprocess did not take must never be treated as applied: Happy would
     * show one mode while Claude runs another.
     */
    const applyLiveControl = async (request: Promise<void>, label: string): Promise<boolean> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                request,
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`${label} timeout`)), 3000);
                }),
            ]);
            return true;
        } catch (e) {
            logger.debug(`[remote]: ${label} failed`, e);
            return false;
        } finally {
            clearTimeout(timer);
        }
    };

    // Queued messages steered into the running turn go to the Claude running it, once it has shown
    // it can take them
    let currentSteer: ClaudeSteer | null = null;
    session.client.onPendingSteer(async (message, pendingId) => currentSteer
        ? currentSteer(message.content, pendingId)
        : { accepted: false, reason: 'not_running' });

    // graceful: stop the current turn but keep the subprocess warm for the next
    // message (stop button / ESC / pending "send now"). Default hard path tears
    // the process down — for switch / exit / interrupt fallback.
    async function abort(opts?: { graceful?: boolean }) {
        // Capture locally so a new query round can't overwrite mid-abort.
        const query = currentQuery;
        const controller = abortController;
        const future = abortFuture;

        // Idempotent: a hard abort already fired, just wait for completion.
        if (controller?.signal.aborted) {
            await future?.promise;
            return;
        }

        // Interrupt the current turn. The SDK also cancels in-flight can_use_tool
        // requests, rejecting pending permission prompts so Claude isn't blocked.
        const interrupted = query !== null && await applyLiveControl(query.interrupt(), 'interrupt');

        // Graceful: leave the process running — claudeRemote() handles the result,
        // calls onReady(), and waits on nextMessage() on the same warm process.
        if (interrupted && opts?.graceful) {
            return;
        }

        // Hard: SIGTERM (→ SIGKILL after 3s via query.ts cleanup) and unblock the
        // queue/stdin so claudeRemote() can return.
        if (controller && !controller.signal.aborted) {
            controller.abort();
        }

        await future?.promise;
    }

    async function doAbort() {
        logger.debug('[remote]: doAbort');
        await abort({ graceful: true });
    }

    async function doSwitch() {
        logger.debug('[remote]: doSwitch');
        if (!exitReason) {
            exitReason = 'switch';
        }
        await abort();
    }

    // When to abort
    session.client.rpcHandlerManager.registerHandler('abort', doAbort); // When abort clicked
    session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When switch clicked
    // Track last synced `supportsSideQuestion` value; SideQuestionRpcController is registered at session scope in runClaude.ts.
    let sideQuestionSupported: boolean | null = null;
    // Removed catch-all stdin handler - now handled by RemoteModeDisplay keyboard handlers

    // Create permission handler
    const permissionHandler = new PermissionHandler(session);

    /**
     * Apply a model / permission-mode change (incl. plan) to the warm subprocess — no respawn, no
     * context reload. False when anything else changed (effort, system prompt, tools) or the
     * subprocess refused or did not answer a request; the caller then restarts in the new mode.
     */
    const tryHotSwap = async (query: Query, from: EnhancedMode, to: EnhancedMode): Promise<boolean> => {
        if (enhancedModeRestartHash(from) !== enhancedModeRestartHash(to) || !isClaudeMode(to.permissionMode)) return false;
        const requests: Promise<boolean>[] = [];
        if (from.model !== to.model) {
            requests.push(applyLiveControl(query.setModel(to.model), 'set_model'));
        }
        const permissionMode = toRunnableClaudeMode(to.permissionMode);
        if (toRunnableClaudeMode(from.permissionMode) !== permissionMode) {
            requests.push(applyLiveControl(query.setPermissionMode(permissionMode), 'set_permission_mode'));
        }
        return (await Promise.all(requests)).every(Boolean);
    };

    session.client.rpcHandlerManager.registerHandler<{ mode?: PermissionMode }, boolean>(
        'permission-mode-changed',
        async (payload) => {
            const requested = payload?.mode;
            // Refused (false) only when Claude cannot run the mode at all — bypassPermissions as root
            // outside a sandbox — so the app keeps showing the mode Claude actually runs
            if (!isClaudeMode(requested) || toRunnableClaudeMode(requested) !== requested) {
                logger.debug('[remote]: permission mode via rpc refused', { mode: requested });
                return false;
            }
            // Send set_permission_mode to the subprocess before resolving any pending tool calls
            // so the CLI updates its mode first, then immediately resumes pending requests.
            if (currentQuery) void applyLiveControl(currentQuery.setPermissionMode(requested), 'set_permission_mode');
            permissionHandler.handleModeChange(requested);
            logger.debug(`[remote]: permission mode updated via rpc to ${requested}`);
            return true;
        }
    );

    // Create outgoing message queue
    const messageQueue = new OutgoingMessageQueue(
        (logMessage) => session.client.sendClaudeSessionMessage(logMessage)
    );

    // Set up callback to release delayed messages when permission is requested
    permissionHandler.setOnPermissionRequest((toolCallId: string) => {
        messageQueue.releaseToolCall(toolCallId);
    });

    // Create SDK to Log converter (pass responses from permissions)
    const sdkToLogConverter = new SDKToLogConverter({
        sessionId: session.sessionId || 'unknown',
        cwd: session.path,
        version: process.env.npm_package_version
    }, permissionHandler.getResponses());


    // Sync model & reasoning effort into session metadata (mirrors Codex's syncSessionModelInfo)
    let currentSyncedModel: string | undefined;
    let currentSyncedEffort: string | undefined;
    // Tracks tools/slash commands already synced from system/init so we skip redundant updates
    let currentSyncedToolsSig: string | undefined;
    let currentSyncedSlashCommandsSig: string | undefined;
    let currentSyncedSlashCommandMetadataSig: string | undefined;
    function syncModelMetadata(mode: EnhancedMode) {
        const model = mode.model;
        const effort = mode.reasoningEffort;
        if (model === currentSyncedModel && effort === currentSyncedEffort) return;
        currentSyncedModel = model;
        currentSyncedEffort = effort;
        session.client.updateMetadata((m) => ({
            ...m,
            ...(model ? { model } : {}),
            ...(effort ? { reasoningEffort: effort } : {}),
        }));
    }

    // Handle messages
    let planModeToolCalls = new Set<string>();
    let ongoingToolCalls = new Map<string, { parentToolCallId: string | null }>();
    // preview_html calls that name a file, keyed by tool call id. The file is read once the call
    // has run: a Write in the same turn may not have created (or rewritten) it when the call streams in.
    const pendingPreviewFiles = new Map<string, { name?: string, input?: unknown }>();
    // Tracks whether the current turn produced any assistant message. Reset when a
    // new user prompt (not a tool_result) arrives — NOT on result, because the SDK
    // can keep emitting late-arriving assistant messages after `result` which would
    // otherwise poison the next turn's detection.
    // Used to surface result.result text when Claude Code emits only a result
    // (e.g. unknown slash command like `/foo` → result.result = "Unknown command: /foo").
    let hadAssistantMessage = false;

    // Effective context window as Claude Code sees it — honours /autocompact, --autocompact and
    // autoCompactWindow settings, so the app's usage bar matches when Claude will actually compact.
    // Lives in agentState rather than metadata: only the CLI writes agentState, so an app that
    // predates the field can't drop it by rewriting.
    let currentSyncedContextWindowSize: number | undefined;
    let autoCompactEnabled = true;
    const contextUsageTracker = new ClaudeTurnContextUsageTracker();
    function syncContextUsage(query: Query, fallbackGeneration: number | null = null) {
        query.getContextUsage()
            .then((usage) => {
                if (typeof (usage as { isAutoCompactEnabled?: boolean } | null)?.isAutoCompactEnabled === 'boolean') {
                    autoCompactEnabled = Boolean((usage as { isAutoCompactEnabled?: boolean }).isAutoCompactEnabled);
                }
                const size = usage?.maxTokens;
                if (size && size > 0 && size !== currentSyncedContextWindowSize) {
                    currentSyncedContextWindowSize = size;
                    session.client.updateAgentState((state) => ({ ...state, contextWindowSize: size }));
                }
                if (fallbackGeneration !== null && contextUsageTracker.isGenerationCurrent(fallbackGeneration)) {
                    const resolved = resolveFallbackContextUsage(usage);
                    if (resolved) {
                        if (resolved.apiUsage) {
                            session.client.sendUsageData(resolved.apiUsage, resolved.model);
                        }
                        session.client.sendAgentMessage('claude', {
                            type: 'token_count',
                            id: randomUUID(),
                            context_used_tokens: resolved.contextUsedTokens,
                            ...(resolved.contextWindowSize ? { context_window_size: resolved.contextWindowSize } : {}),
                            ...(resolved.outputTokens !== undefined ? { last_token_usage: { output_tokens: resolved.outputTokens } } : {}),
                            ...(resolved.model ? { model: resolved.model } : {}),
                        });
                        logger.debug('[remote]: synced fallback context usage after result', {
                            contextUsedTokens: resolved.contextUsedTokens,
                            contextWindowSize: resolved.contextWindowSize,
                            source: resolved.apiUsage ? 'apiUsage' : 'totalTokens',
                        });
                    }
                }
            })
            .catch((error) => logger.debug('[remote]: failed to sync context usage', error));
    }

    function syncInitCapabilities(init: SDKSystemMessage, initResult: SDKInitializeResult | null) {
        const sdkCommands: SDKCommandInfo[] = Array.isArray(initResult?.commands) ? initResult.commands : [];
        const supportsSideQuestion = initResult !== null ? hasClaudeSideQuestionCapability(initResult) : undefined;
        const sideQuestionChanged = supportsSideQuestion !== undefined && sideQuestionSupported !== supportsSideQuestion;
        const nextModel = init.model && init.model !== currentSyncedModel ? init.model : undefined;
        const toolsSig = init.tools ? JSON.stringify(init.tools) : undefined;
        const slashCommandsSig = init.slash_commands ? JSON.stringify(init.slash_commands) : undefined;
        const slashCommandMetadata = buildClaudeSlashCommandMetadata({
            slashCommands: init.slash_commands,
            skills: init.skills,
            plugins: init.plugins,
            sdkCommands,
            cwd: init.cwd,
        });
        const slashCommandMetadataSig = slashCommandMetadata ? JSON.stringify(slashCommandMetadata) : undefined;
        const toolsChanged = toolsSig !== undefined && toolsSig !== currentSyncedToolsSig;
        const slashCommandsChanged = slashCommandsSig !== undefined && slashCommandsSig !== currentSyncedSlashCommandsSig;
        const slashCommandMetadataChanged = slashCommandMetadataSig !== undefined && slashCommandMetadataSig !== currentSyncedSlashCommandMetadataSig;
        if (nextModel || toolsChanged || slashCommandsChanged || slashCommandMetadataChanged || sideQuestionChanged) {
            if (nextModel) currentSyncedModel = nextModel;
            if (toolsChanged) currentSyncedToolsSig = toolsSig;
            if (slashCommandsChanged) currentSyncedSlashCommandsSig = slashCommandsSig;
            if (slashCommandMetadataChanged) currentSyncedSlashCommandMetadataSig = slashCommandMetadataSig;
            if (sideQuestionChanged) sideQuestionSupported = supportsSideQuestion;
            if (nextModel) {
                session.client.updateMetadata((m) => ({
                    ...m,
                    model: nextModel,
                }));
            }
            if (toolsChanged || slashCommandsChanged || slashCommandMetadataChanged || sideQuestionChanged) {
                session.client.updateCapabilities((currentCapabilities) => ({
                    ...currentCapabilities,
                    ...(toolsChanged ? { tools: init.tools } : {}),
                    ...(slashCommandsChanged ? { slashCommands: init.slash_commands } : {}),
                    ...(slashCommandMetadataChanged ? { slashCommandMetadata } : {}),
                    ...(sideQuestionChanged ? {
                        supportsSideQuestion,
                        sideQuestionMode: supportsSideQuestion ? 'cache-safe' : undefined,
                    } : {}),
                }));
            }
        }
    }

    function onMessage(message: SDKMessage) {
        // Cache all real-time rate_limit_event windows (allowed, allowed_warning, rejected)
        // so native /usage can merge passive stream snapshots with detached get_usage reads.
        session.rateLimitCache.observeMessage(message);

        // Write to message log
        formatClaudeMessageForInk(message, messageBuffer);

        // Sync capabilities from system/init: the actual model ID (e.g. "claude-opus-4-8",
        // lets the app pick the right context window) plus tools and slash commands for
        // autocomplete. The eager probe in runClaude populates these before the first message;
        // this keeps them correct/refreshed from the real session (and covers cases the probe misses).
        if (message.type === 'system' && (message as SDKSystemMessage).subtype === 'init') {
            const init = message as SDKSystemMessage;
            const queryRef = currentQuery;
            // system/init only carries command names. Ask Claude for descriptions and capabilities
            // (including `get_usage_detached_v1` and `side_question_message_v1`) before syncing;
            // falls back gracefully on error/timeout.
            const sdkInit = queryRef?.initialize() ?? Promise.resolve(null);
            sdkInit
                .then((initResult) => {
                    syncInitCapabilities(init, initResult);
                    if (initResult) {
                        const accountUsageMode = queryRef?.supportsDetachedUsage() ? 'live-pull' : 'passive-stream';
                        session.client.updateCapabilities((currentCapabilities) => ({
                            ...currentCapabilities,
                            supportsAccountUsage: true,
                            accountUsageMode,
                        }));
                    }
                })
                .catch((error) => logger.debug('[remote]: failed to sync init capabilities', error));
        }

        if (message.type === 'system' && (message as SDKSystemMessage).subtype === 'compact_boundary') {
            contextUsageTracker.reset();
        }

        // Re-read after every turn: /autocompact or a model switch may have changed the window,
        // and gateways that omit streaming usage until message_delta need a post-turn fallback.
        if (currentQuery && (message.type === 'result' || (message.type === 'system' && (message as SDKSystemMessage).subtype === 'init'))) {
            const fallbackGeneration = message.type === 'result'
                ? contextUsageTracker.takeResultFallbackToken()
                : null;
            syncContextUsage(currentQuery, fallbackGeneration);
        }

        // Claude changes the conversation's name as the work moves on. Keep the app's copy in step,
        // but a title the reader pinned through the app wins, exactly as it does for Codex.
        if (message.type === 'system' && (message as { subtype?: string }).subtype === 'session_title_changed') {
            const title = (message as { title?: unknown }).title;
            if (typeof title === 'string' && title.trim()) {
                const nextTitle = title.trim();
                lastProviderTitle = nextTitle;
                session.client.updateMetadata((currentMetadata) => (
                    currentMetadata.summaryPinned || currentMetadata.summary?.text === nextTitle
                        ? currentMetadata
                        : { ...currentMetadata, summary: { text: nextTitle, updatedAt: Date.now() } }
                ));
            }
        }

        // Handle result messages with errors - send as session event
        if (message.type === 'result') {
            const resultMsg = message as SDKResultMessage;
            if (resultMsg.subtype === 'error_during_execution') {
                const terminalReason = (resultMsg as any).terminal_reason as string | undefined;
                // [ede_diagnostic] lines are Claude Code's internal post-abort noise,
                // never user-actionable. Drop them so the noise is never shown on its
                // own, yet a real error is never masked even if an abort coincided.
                const errors = ((resultMsg as any).errors as string[] | undefined ?? [])
                    .filter((e) => !e.includes('[ede_diagnostic]'));
                if (errors.length > 0) {
                    const errorText = errors.join('\n');
                    session.client.sendSessionEvent({ type: 'message', message: `Error: ${errorText}` });
                    logger.debug('[remote]: sent error_during_execution as session event', { errorCount: errors.length });
                } else if (abortController?.signal.aborted || terminalReason?.startsWith('aborted')) {
                    // Nothing left but abort noise — log only, don't show in UI.
                    logger.debug('[remote]: suppressing post-abort diagnostic', { terminalReason });
                } else {
                    session.client.sendSessionEvent({ type: 'message', message: 'An error occurred during execution' });
                }
            } else if (resultMsg.subtype === 'error_max_turns') {
                // The turn hit --max-turns and stopped mid-way. Without a row the chat just ends, and
                // nothing says why. Sent as a system record so it survives a reload like any message.
                const stopNotice = {
                    type: 'system',
                    subtype: 'happy_notice',
                    content: 'Reached the maximum number of turns; this turn was stopped.',
                    uuid: randomUUID(),
                    sessionId: session.sessionId ?? '',
                    cwd: session.path,
                    timestamp: new Date().toISOString(),
                } as unknown as RawJSONLines;
                messageQueue.enqueue(stopNotice);
            } else if (!hadAssistantMessage && typeof resultMsg.result === 'string' && resultMsg.result.length > 0) {
                // Unknown slash command path: Claude Code returns only a result with text
                // and no assistant stream, leaving the chat blank. Surface the text.
                session.client.sendSessionEvent({ type: 'message', message: resultMsg.result });
                logger.debug('[remote]: forwarded result text as session event (no assistant output this turn)');
            }
            // Result messages don't need further processing (not part of conversation log)
            return;
        }

        // Write to permission handler for tool id resolving
        permissionHandler.onMessage(message);

        if (message.type === 'assistant') {
            hadAssistantMessage = true;
            contextUsageTracker.observeAssistantMessage(message as SDKAssistantMessage);
        }

        // Detect plan mode tool call
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && (c.name === 'exit_plan_mode' || c.name === 'ExitPlanMode')) {
                        logger.debug('[remote]: detected plan mode tool call ' + c.id!);
                        planModeToolCalls.add(c.id! as string);
                    }
                }
            }
        }

        // Track active tool calls
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use') {
                        logger.debug('[remote]: detected tool use ' + c.id! + ' parent: ' + umessage.parent_tool_use_id);
                        ongoingToolCalls.set(c.id!, { parentToolCallId: umessage.parent_tool_use_id ?? null });
                        if (previewHtmlFilePath(c.name, c.input as Record<string, unknown> | undefined) !== null) {
                            pendingPreviewFiles.set(c.id!, c);
                        }
                    }
                }
            }
        }
        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            const content = umessage.message.content;
            if (typeof content === 'string') {
                // Fresh user prompt (string form) — starts a new turn.
                hadAssistantMessage = false;
            } else if (Array.isArray(content)) {
                let hasToolResult = false;
                let hasNonToolResult = false;
                for (let c of content) {
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        hasToolResult = true;
                        ongoingToolCalls.delete(c.tool_use_id);

                        // The held tool call shares this block with its queued log message, so
                        // inlining here fills in the document before the call is released.
                        const preview = pendingPreviewFiles.get(c.tool_use_id);
                        if (preview) {
                            pendingPreviewFiles.delete(c.tool_use_id);
                            preview.input = inlinePreviewHtmlFileArgs(preview.name, preview.input as Record<string, unknown> | undefined);
                        }

                        // When tool result received, release any delayed messages for this tool call
                        messageQueue.releaseToolCall(c.tool_use_id);
                    } else {
                        hasNonToolResult = true;
                    }
                }
                // If this user message has any non-tool-result content (text/image/etc.)
                // and no tool_result, it's a fresh user prompt — reset per-turn tracking.
                if (hasNonToolResult && !hasToolResult) {
                    hadAssistantMessage = false;
                }
            }
        }

        // Convert SDK message to log format and send to client
        let msg = message;

        // Hack plan mode exit
        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                msg = {
                    ...umessage,
                    message: {
                        ...umessage.message,
                        content: umessage.message.content.map((c) => {
                            if (c.type === 'tool_result' && c.tool_use_id && planModeToolCalls.has(c.tool_use_id!)) {
                                if (c.content === PLAN_FAKE_REJECT) {
                                    logger.debug('[remote]: hack plan mode exit');
                                    logger.debugLargeJson('[remote]: hack plan mode exit', c);
                                    return {
                                        ...c,
                                        is_error: false,
                                        content: 'Plan approved',
                                        mode: c.mode
                                    }
                                } else {
                                    return c;
                                }
                            }
                            return c;
                        })
                    }
                }
            }
        }

        const logMessage = sdkToLogConverter.convert(msg);
        if (logMessage) {
            // Add permissions field to tool result content
            if (logMessage.type === 'user' && logMessage.message?.content) {
                const content = Array.isArray(logMessage.message.content)
                    ? logMessage.message.content
                    : [];

                // Modify the content array to add permissions to each tool_result
                for (let i = 0; i < content.length; i++) {
                    const c = content[i];
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        const responses = permissionHandler.getResponses();
                        const response = responses.get(c.tool_use_id);

                        if (response) {
                            const permissions: PermissionsField = {
                                date: response.receivedAt || Date.now(),
                                result: response.approved ? 'approved' : 'denied'
                            };

                            // Add optional fields if they exist
                            if (response.mode) {
                                permissions.mode = response.mode;
                            }

                            if (response.allowTools && response.allowTools.length > 0) {
                                permissions.allowedTools = response.allowTools;
                            }

                            // Add permissions directly to the tool_result content object
                            content[i] = {
                                ...c,
                                permissions
                            };
                        }
                    }
                }
            }

            // Queue message with optional delay for tool calls
            if (logMessage.type === 'assistant' && message.type === 'assistant') {
                const assistantMsg = message as SDKAssistantMessage;
                const toolCallIds: string[] = [];

                if (assistantMsg.message.content && Array.isArray(assistantMsg.message.content)) {
                    for (const block of assistantMsg.message.content) {
                        if (block.type === 'tool_use' && block.id) {
                            toolCallIds.push(block.id);
                        }
                    }
                }

                if (toolCallIds.length > 0) {
                    // Check if this is a sidechain tool call (has parent_tool_use_id)
                    const isSidechain = assistantMsg.parent_tool_use_id !== undefined;
                    // A preview_html call naming a file waits for its result, which inlines the
                    // document — so the client receives the document instead of a path it cannot read.
                    const hold = toolCallIds.some((id) => pendingPreviewFiles.has(id));

                    if (hold) {
                        messageQueue.enqueue(logMessage, { toolCallIds, hold });
                        return; // Don't queue again below
                    }
                    if (!isSidechain) {
                        // Top-level tool call - queue with delay
                        messageQueue.enqueue(logMessage, {
                            delay: 250,
                            toolCallIds
                        });
                        return; // Don't queue again below
                    }
                }
            }

            // Queue all other messages immediately (no delay)
            messageQueue.enqueue(logMessage);
        }

        // Insert a fake message to start the sidechain
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && (c.name === 'Task' || c.name === 'Agent') && c.input && typeof (c.input as any).prompt === 'string') {
                        const logMessage2 = sdkToLogConverter.convertSidechainUserMessage(c.id!, (c.input as any).prompt);
                        if (logMessage2) {
                            messageQueue.enqueue(logMessage2);
                        }
                    }
                }
            }
        }
    }

    try {
        let pending: {
            message: QueueMessageContent;
            mode: EnhancedMode;
            hash: string;
        } | null = null;

        // Track session ID to detect when it actually changes
        // This prevents context loss when mode changes (permission mode, model, etc.)
        // without starting a new session. Only reset parent chain when session ID
        // actually changes (e.g., new session started or /clear command used).
        // See: https://github.com/anthropics/happy-cli/issues/143
        let previousSessionId: string | null = null;
        let lastActiveMode: EnhancedMode | null = null;
        let idleStopTriggered = false;
        const promptCacheClock = new ClaudePromptCacheClock();
        const idleCompaction = new ClaudeIdleCompactionController({
            isEnabled: async () => (await session.client.getRuntimeFeatureFlags()).claudeIdleCompactionEnabled,
            canCompact: () =>
                !exitReason &&
                !session.thinking &&
                autoCompactEnabled &&
                !pending &&
                session.queue.size() === 0 &&
                currentQuery !== null &&
                lastActiveMode !== null,
            triggerCompact: async () => {
                if (!lastActiveMode) return;
                session.queue.pushIsolate('/compact', lastActiveMode);
            },
            onLog: (m) => logger.debug(m),
        });
        const metaSnap = session.client.getMetadataSnapshot();
        const idleHibernate = new IdleSessionHibernateController({
            eligible: session.startedBy === 'daemon' || metaSnap?.startedBy === 'daemon' || metaSnap?.startedFromDaemon === true,
            isEnabled: async () => (await session.client.getRuntimeFeatureFlags()).idleSessionHibernateEnabled,
            canHibernate: () =>
                !exitReason &&
                !session.thinking &&
                !pending &&
                !session.hasActiveSideQuestion?.() &&
                session.queue.size() === 0 &&
                session.sessionId !== null &&
                Boolean(session.sessionTag) &&
                Boolean(session.client.getMetadataSnapshot()?.machineId),
            canRestartInPlace: () =>
                !exitReason &&
                !session.thinking &&
                !pending &&
                !session.hasActiveSideQuestion?.() &&
                session.queue.size() === 0 &&
                Boolean(session.sessionTag) &&
                Boolean(session.client.getMetadataSnapshot()?.machineId),
            buildSnapshot: () => {
                const snapMeta = session.client.getMetadataSnapshot();
                if (!session.sessionTag || !snapMeta?.machineId) return null;
                const resolvedPermissionMode = lastActiveMode?.permissionMode ?? snapMeta.permissionMode ?? undefined;
                const resolvedModelMode = lastActiveMode?.model ?? snapMeta.model ?? undefined;
                return {
                    version: 1,
                    sessionId: session.client.sessionId,
                    sessionTag: session.sessionTag,
                    ...(session.client.getEncryptionKeyBase64() ? { encryptionKeyBase64: session.client.getEncryptionKeyBase64() } : {}),
                    agent: 'claude',
                    cwd: session.path,
                    ...(session.sessionId ? { nativeSessionId: session.sessionId } : {}),
                    ...(resolvedPermissionMode ? { permissionMode: resolvedPermissionMode } : {}),
                    ...(resolvedModelMode ? { modelMode: resolvedModelMode } : {}),
                    ...(lastActiveMode?.reasoningEffort ? { reasoningEffort: lastActiveMode.reasoningEffort } : {}),
                    ...(lastActiveMode?.appendSystemPrompt ? { appendSystemPrompt: lastActiveMode.appendSystemPrompt } : {}),
                    extraEnv: captureHibernationExtraEnv(),
                    hibernatedAt: Date.now(),
                };
            },
            requestHibernate: () => {
                const mid = session.client.getMetadataSnapshot()?.machineId;
                if (!mid) return Promise.resolve({ ok: false, reason: 'missing_machine_id' });
                return session.client.requestHibernate(mid);
            },
            onHibernated: async () => {
                exitReason = 'exit';
                idleCompaction.dispose();
                idleSubprocess.dispose();
                session.cleanup();
                stopCaffeinate();
                await session.client.close();
                if (currentQuery) {
                    await abort({ graceful: false }).catch(() => {});
                }
                process.exit(0);
            },
            onLog: (m) => logger.debug(m),
        });
        registerInPlaceRestartRpc(session.client.rpcHandlerManager, idleHibernate);
        const idleSubprocess = new IdleSubprocessController({
            isEnabled: async () => (await session.client.getRuntimeFeatureFlags()).idleSubprocessStopEnabled,
            canStop: () =>
                !exitReason &&
                !session.thinking &&
                !pending &&
                session.queue.size() === 0 &&
                currentQuery !== null &&
                session.sessionId !== null,
            onIdleStop: async () => {
                idleStopTriggered = true;
                await abort({ graceful: false });
            },
            onAfterIdle: () => {
                idleHibernate.arm();
            },
            onLog: (m) => logger.debug(m),
        });

        // Arm idle timers immediately on startup/wake so sessions woken without receiving a
        // chat message (e.g. via a non-chat RPC) still release/hibernate once idle.
        if (!exitReason && !pending && session.queue.size() === 0) {
            idleSubprocess.arm();
        }

        try {
        while (!exitReason) {
            idleStopTriggered = false;
            logger.debug('[remote]: launch');
            messageBuffer.addMessage('═'.repeat(40), 'status');

            // Only reset parent chain and show "new session" message when session ID actually changes
            const isNewSession = session.sessionId !== previousSessionId;
            if (isNewSession) {
                promptCacheClock.reset();
                idleCompaction.cancel();
                messageBuffer.addMessage('Starting new Claude session...', 'status');
                // A brand-new conversation only gets its id during its first run, so that change
                // keeps the "don't ask again" rules; a different conversation (/clear) drops them
                permissionHandler.reset({ keepAllowedTools: previousSessionId === null });
                sdkToLogConverter.resetParentChain(); // Reset parent chain for new conversation
                logger.debug(`[remote]: New session detected (previous: ${previousSessionId}, current: ${session.sessionId})`);
            } else {
                messageBuffer.addMessage('Continuing Claude session...', 'status');
                logger.debug(`[remote]: Continuing existing session: ${session.sessionId}`);
            }

            previousSessionId = session.sessionId;
            const controller = new AbortController();
            abortController = controller;
            abortFuture = new Future<void>();
            let modeHash: string | null = null;
            let mode: EnhancedMode | null = null;
            try {
                const remoteResult = await claudeRemote({
                    sessionId: session.sessionId,
                    path: session.path,
                    allowedTools: session.allowedTools ?? [],
                    mcpServers: session.mcpServers,
                    hookSettingsPath: session.hookSettingsPath,
                    includeChatTitle: !session.client.isTitlePinned,
                    jsRuntime: session.jsRuntime,
                    canCallTool: permissionHandler.handleToolCall,
                    isAborted: (toolCallId: string) => {
                        return permissionHandler.isAborted(toolCallId);
                    },
                    nextMessage: async () => {
                        if (pending) {
                            let p = pending;
                            pending = null;
                            idleCompaction.cancel();
                            idleSubprocess.disarm();
                            idleHibernate.disarm();
                            // The subprocess is being spawned with this mode — make it the
                            // baseline so the next mode change is detected against it.
                            modeHash = p.hash;
                            mode = p.mode;
                            lastActiveMode = p.mode;
                            permissionHandler.handleModeChange(p.mode.permissionMode);
                            syncModelMetadata(p.mode);
                            contextUsageTracker.reset();
                            return p;
                        }

                        let msg = await session.queue.waitForMessagesAndGetAsString(controller.signal);

                        // Check if mode has changed
                        if (msg) {
                            idleCompaction.cancel();
                            idleSubprocess.disarm();
                            idleHibernate.disarm();
                            const modeChanged = (modeHash !== null && msg.hash !== modeHash) || msg.isolate;
                            const incomingMode = withRunningContextWindow(msg.mode, mode, currentSyncedContextWindowSize);
                            if (modeChanged) {
                                const query = currentQuery;
                                const hotSwapped = !msg.isolate && mode !== null && query !== null
                                    && await tryHotSwap(query, mode, incomingMode);
                                if (!hotSwapped) {
                                    logger.debug('[remote]: mode has changed, pending message');
                                    pending = msg;
                                    return null;
                                }
                                logger.debug(`[remote]: mode hot-swapped (model: ${msg.mode.model ?? 'default'}, permissionMode: ${msg.mode.permissionMode})`);
                            } else if (currentQuery && isClaudeMode(incomingMode.permissionMode)) {
                                // Re-assert the mode with every message: the subprocess can change its own
                                // mode (e.g. EnterPlanMode), or have missed an RPC switch, without Happy knowing
                                void applyLiveControl(currentQuery.setPermissionMode(toRunnableClaudeMode(incomingMode.permissionMode)), 'set_permission_mode');
                            }
                            modeHash = msg.hash;
                            mode = incomingMode;
                            lastActiveMode = incomingMode;
                            permissionHandler.handleModeChange(mode.permissionMode);
                            syncModelMetadata(mode);
                            contextUsageTracker.reset();
                            return {
                                message: msg.message,
                                mode: msg.mode
                            }
                        }

                        // Exit
                        return null;
                    },
                    onSessionFound: (sessionId) => {
                        // Update converter's session ID when new session is found
                        sdkToLogConverter.updateSessionId(sessionId);
                        session.onSessionFound(sessionId);
                    },
                    onThinkingChange: session.onThinkingChange,
                    flushOutgoing: () => messageQueue.flush(),
                    onTurnEnd: () => session.client.endTurn(),
                    claudeEnvVars: session.claudeEnvVars,
                    claudeArgs: session.claudeArgs,
                    onMessage: (message) => {
                        promptCacheClock.observeMessage(message);
                        onMessage(message);
                    },
                    onCompletionEvent: (message: string) => {
                        logger.debug(`[remote]: Completion event: ${message}`);
                        session.client.sendSessionEvent({ type: 'message', message });
                    },
                    onSessionReset: () => {
                        logger.debug('[remote]: Session reset');
                        promptCacheClock.reset();
                        contextUsageTracker.reset();
                        idleCompaction.cancel();
                        session.clearSessionId();
                    },
                    onSteerChange: (steer) => {
                        currentSteer = steer;
                        if (steer) session.client.updateCapabilities((capabilities) => ({ ...capabilities, canSteer: true }));
                    },
                    onSteerResult: (pendingId, outcome) => session.client.reportPendingSteer(pendingId, outcome),
                    onQueryCreated: (q) => {
                        currentQuery = q;
                        session.activeQuery = q;
                    },
                    onReady: () => {
                        if (!pending && session.queue.size() === 0) {
                            session.client.sendSessionEvent({ type: 'ready' });
                            session.api.push().sendCompletionToAllDevices(
                                'It\'s ready!',
                                `Claude is waiting for your command`,
                                { sessionId: session.client.sessionId }
                            );
                            // Flush outbox before setting taskCompleted so tool_result
                            // messages arrive at the app before the agentState update.
                            // Without this, taskCompleted (sent via Socket.IO) can race
                            // ahead of tool_result (sent via HTTP outbox), causing the
                            // app's recovery logic to show a false "ended without result".
                            session.client.flush().finally(() => {
                                session.client.updateAgentState((state) => ({
                                    ...state,
                                    taskCompleted: Date.now()
                                }));
                            });
                            // Arm 54m 1h-cache pre-compaction and 60m idle subprocess release
                            idleCompaction.arm(promptCacheClock.current);
                            idleSubprocess.arm();
                        }
                    },
                    signal: abortController.signal,
                });
                
                // Consume one-time Claude flags after spawn
                session.consumeOneTimeFlags();
                
                if (!exitReason && abortController.signal.aborted && !idleStopTriggered) {
                    session.client.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                }
            } catch (e) {
                const errorMessage = e instanceof Error ? e.message : String(e);
                logger.debug('[remote]: launch error', e);
                if (!exitReason) {
                    session.client.sendSessionEvent({ type: 'message', message: `Process exited unexpectedly: ${errorMessage}` });
                    continue;
                }
            } finally {

                logger.debug('[remote]: launch finally');
                currentQuery = null;
                session.activeQuery = null;

                // Terminate all ongoing tool calls
                for (let [toolCallId, { parentToolCallId }] of ongoingToolCalls) {
                    const converted = sdkToLogConverter.generateInterruptedToolResult(toolCallId, parentToolCallId);
                    if (converted) {
                        logger.debug('[remote]: terminating tool call ' + toolCallId + ' parent: ' + parentToolCallId);
                        session.client.sendClaudeSessionMessage(converted);
                    }
                }
                ongoingToolCalls.clear();
                pendingPreviewFiles.clear();

                // Flush any remaining messages in the queue
                logger.debug('[remote]: flushing message queue');
                await messageQueue.flush();
                messageQueue.destroy();
                logger.debug('[remote]: message queue flushed');

                // Reset abort controller and future
                abortController = null;
                abortFuture?.resolve(undefined);
                abortFuture = null;
                logger.debug('[remote]: launch done');
                // The conversation goes on in the next run, so its "don't ask again" rules stay
                permissionHandler.reset({ keepAllowedTools: true });
                modeHash = null;
                mode = null;
            }
        }
        } finally {
            session.client.off('title-changed', handleExternalTitleChanged);
            idleCompaction.dispose();
            idleSubprocess.dispose();
            idleHibernate.dispose();
        }
    } finally {

        // Clean up permission handler
        permissionHandler.reset();

        // Reset Terminal — hand stdin cleanly back to the next consumer.
        // Unmount Ink FIRST: it restores its own stdin state (raw mode, key
        // listeners) during teardown, so that must run before we touch stdin.
        if (inkInstance) {
            inkInstance.unmount();
        }
        // Drain keystrokes buffered while Ink owned stdin (the extra spaces from
        // the double-space switch, or anything typed during the switch delay) so
        // they don't leak into the next interactive child via stdio: 'inherit'.
        // Raw mode is kept on through the drain only when we hand off to local
        // mode (claude re-asserts raw itself, avoiding a cooked-echo race); on a
        // full exit we restore cooked mode so the user's shell stays usable.
        await cleanupStdinAfterInk({
            stdin: process.stdin,
            drainMs: 150,
            leaveRawMode: exitReason === 'switch',
            onDebug: ({ bytes, chunks }) => logger.debug(`[remote] drained ${bytes}B / ${chunks} chunk(s) from stdin before handoff`),
        });
        messageBuffer.clear();
        session.queue.setOnMessage(null);

        // Resolve abort future
        if (abortFuture) { // Just in case of error
            abortFuture.resolve(undefined);
        }
    }

    return exitReason || 'exit';
}
