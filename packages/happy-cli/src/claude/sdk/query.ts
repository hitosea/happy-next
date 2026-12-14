/**
 * Main query implementation for Claude Code SDK
 * Handles spawning Claude process and managing message streams
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { Stream } from './stream'
import {
    type QueryOptions,
    type QueryPrompt,
    type SDKMessage,
    type ControlResponseHandler,
    type SDKControlRequest,
    type ControlRequest,
    type SDKControlResponse,
    type CanCallToolCallback,
    type CanUseToolControlRequest,
    type CanUseToolControlResponse,
    type ControlCancelRequest,
    type PermissionResult,
    type SetPermissionModeRequest,
    type SetModelRequest,
    type RenameSessionRequest,
    type InitializeRequest,
    type SDKInitializeResponse,
    type SDKInitializeResult,
    type SDKCommandInfo,
    type GetContextUsageRequest,
    type SDKContextUsage,
    type GetUsageRequest,
    type SDKUsageResponse,
    CLAUDE_GET_USAGE_DETACHED_CAPABILITY,
    type SideQuestionRequest,
    type SDKSideQuestionResult,
    type SDKControlRequestProgressMessage,
    ControlRequestError,
    AbortError
} from './types'
import { getDefaultClaudeCodePath, getCleanEnv, logDebug, streamToStdin } from './utils'
import type { Writable } from 'node:stream'
import { logger } from '@/ui/logger'

/**
 * Query class manages Claude Code process interaction
 */
export class Query implements AsyncIterableIterator<SDKMessage> {
    private pendingControlResponses = new Map<string, ControlResponseHandler>()
    private controlProgressListeners = new Map<string, (msg: SDKControlRequestProgressMessage) => void>()
    private cancelControllers = new Map<string, AbortController>()
    private sdkMessages: AsyncIterableIterator<SDKMessage>
    private inputStream = new Stream<SDKMessage>()
    private canCallTool?: CanCallToolCallback
    private initializeResult: SDKInitializeResponse | null = null
    private initializePromise: Promise<SDKInitializeResponse | null> | null = null

    constructor(
        private childStdin: Writable | null,
        private childStdout: NodeJS.ReadableStream,
        private processExitPromise: Promise<void>,
        canCallTool?: CanCallToolCallback
    ) {
        this.canCallTool = canCallTool
        this.readMessages()
        this.sdkMessages = this.readSdkMessages()
    }

    /**
     * Set an error on the stream
     */
    setError(error: Error): void {
        this.inputStream.error(error)
    }

    /**
     * AsyncIterableIterator implementation
     */
    next(...args: [] | [undefined]): Promise<IteratorResult<SDKMessage>> {
        return this.sdkMessages.next(...args)
    }

    return(value?: any): Promise<IteratorResult<SDKMessage>> {
        if (this.sdkMessages.return) {
            return this.sdkMessages.return(value)
        }
        return Promise.resolve({ done: true, value: undefined })
    }

    throw(e: any): Promise<IteratorResult<SDKMessage>> {
        if (this.sdkMessages.throw) {
            return this.sdkMessages.throw(e)
        }
        return Promise.reject(e)
    }

    [Symbol.asyncIterator](): AsyncIterableIterator<SDKMessage> {
        return this.sdkMessages
    }

    /**
     * Read messages from Claude process stdout
     */
    private async readMessages(): Promise<void> {
        const rl = createInterface({ input: this.childStdout })

        try {
            for await (const line of rl) {
                if (line.trim()) {
                    try {
                        const message = JSON.parse(line) as SDKMessage | SDKControlResponse

                        if (message.type === 'control_response') {
                            const controlResponse = message as SDKControlResponse
                            const requestId = controlResponse.response.request_id
                            const handler = this.pendingControlResponses.get(requestId)
                            if (handler) {
                                this.pendingControlResponses.delete(requestId)
                                handler(controlResponse.response)
                            }
                            continue
                        } else if (message.type === 'control_request') {
                            // Not awaited: a can_use_tool request waits on the user, and the read loop must
                            // keep delivering control responses (set_model, set_permission_mode, interrupt)
                            // and cancel requests for it in the meantime
                            void this.handleControlRequest(message as unknown as CanUseToolControlRequest)
                                .catch((error) => logger.debug(`[Claude SDK] control request failed: ${error}`))
                            continue
                        } else if (message.type === 'control_cancel_request') {
                            this.handleControlCancelRequest(message as unknown as ControlCancelRequest)
                            continue
                        } else if (
                            message.type === 'system'
                            && (message as { subtype?: unknown }).subtype === 'control_request_progress'
                        ) {
                            const progressMsg = message as unknown as SDKControlRequestProgressMessage
                            const listener = typeof progressMsg.request_id === 'string'
                                ? this.controlProgressListeners.get(progressMsg.request_id)
                                : undefined
                            if (listener) {
                                try {
                                    listener(progressMsg)
                                } catch (listenerError) {
                                    logger.debug('[Claude SDK] control_request_progress listener failed:', listenerError)
                                }
                            }
                            continue
                        }

                        this.inputStream.enqueue(message)
                    } catch (e) {
                        logger.debug(line)
                    }
                }
            }
            await this.processExitPromise
        } catch (error) {
            this.inputStream.error(error as Error)
        } finally {
            this.inputStream.done()
            this.cleanupControllers()
            this.rejectPendingControlResponses('Claude Code process exited before control response')
            rl.close()
        }
    }

    /**
     * Async generator for SDK messages
     */
    private async *readSdkMessages(): AsyncIterableIterator<SDKMessage> {
        for await (const message of this.inputStream) {
            yield message
        }
    }

    /**
     * Send interrupt request to Claude
     */
    async interrupt(): Promise<void> {
        if (!this.childStdin) {
            throw new Error('Interrupt requires --input-format stream-json')
        }

        await this.request({
            subtype: 'interrupt'
        }, this.childStdin)
    }

    async setPermissionMode(mode: SetPermissionModeRequest['mode']): Promise<void> {
        if (!this.childStdin) {
            throw new Error('setPermissionMode requires --input-format stream-json')
        }
        const req: SetPermissionModeRequest = { subtype: 'set_permission_mode', mode }
        await this.request(req, this.childStdin)
    }

    async setModel(model?: string): Promise<void> {
        if (!this.childStdin) {
            throw new Error('setModel requires --input-format stream-json')
        }
        const req: SetModelRequest = { subtype: 'set_model', model }
        await this.request(req, this.childStdin)
    }

    async renameSession(title: string, sessionId: string): Promise<void> {
        if (!this.childStdin) {
            throw new Error('renameSession requires --input-format stream-json')
        }
        const req: RenameSessionRequest = {
            subtype: 'rename_session',
            title,
            source: 'host',
            session_id: sessionId,
        }
        await this.request(req, this.childStdin)
    }

    /**
     * Query Claude Code's `initialize` control response (commands, capabilities, account).
     * Memoized per Query instance so repeated callers do not spam `initialize`.
     */
    async initialize(timeoutMs = 3000): Promise<SDKInitializeResult | null> {
        if (!this.childStdin) {
            throw new Error('initialize requires --input-format stream-json')
        }
        if (this.initializeResult) {
            return this.initializeResult
        }
        if (this.initializePromise) {
            return this.initializePromise
        }

        const req: InitializeRequest = { subtype: 'initialize' }
        const childStdin = this.childStdin
        const run = (async (): Promise<SDKInitializeResponse | null> => {
            let timer: NodeJS.Timeout | undefined
            try {
                const response = await Promise.race([
                    this.request(req, childStdin),
                    new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs) }),
                ])
                const payload = response?.response
                if (payload && typeof payload === 'object') {
                    this.initializeResult = payload as SDKInitializeResponse
                    return this.initializeResult
                }
                return null
            } catch (error) {
                logger.debug('[Claude SDK] initialize failed:', error)
                return null
            } finally {
                clearTimeout(timer)
                this.initializePromise = null
            }
        })()

        this.initializePromise = run
        return run
    }

    /** Capabilities reported by Claude Code's `initialize` response, or null if not yet initialized. */
    getInitializeResponse(): SDKInitializeResponse | null {
        return this.initializeResult
    }

    /** True when `initialize.capabilities` advertises `get_usage_detached_v1`. */
    supportsDetachedUsage(): boolean {
        return Array.isArray(this.initializeResult?.capabilities)
            && this.initializeResult.capabilities.includes(CLAUDE_GET_USAGE_DETACHED_CAPABILITY)
    }

    /**
     * Ask Claude Code for the commands/skills it knows about. Unlike the `system/init` message
     * (names only) this includes descriptions, including for built-in skills that have no file on disk.
     * Best effort: resolves to [] on error or timeout (e.g. a Claude Code build without `initialize`).
     */
    async supportedCommands(timeoutMs = 3000): Promise<SDKCommandInfo[]> {
        if (!this.childStdin) {
            throw new Error('supportedCommands requires --input-format stream-json')
        }
        const init = await this.initialize(timeoutMs)
        return Array.isArray(init?.commands) ? init.commands : []
    }

    /**
     * Fetch official account/session usage via Claude Code's `get_usage` control_request.
     * Only invoked when `initialize.capabilities` includes `get_usage_detached_v1`.
     */
    async getUsage(timeoutMs = 8000): Promise<{
        supported: boolean
        initialize: SDKInitializeResponse | null
        usage: SDKUsageResponse | null
        error?: string
    }> {
        if (!this.childStdin) {
            throw new Error('getUsage requires --input-format stream-json')
        }
        const init = await this.initialize(Math.min(timeoutMs, 3000))
        if (!init) {
            return {
                supported: false,
                initialize: null,
                usage: null,
                error: 'Claude CLI initialize timed out or failed',
            }
        }
        const supported = Array.isArray(init.capabilities)
            && init.capabilities.includes(CLAUDE_GET_USAGE_DETACHED_CAPABILITY)
        if (!supported) {
            return {
                supported: false,
                initialize: init,
                usage: null,
            }
        }

        const req: GetUsageRequest = {
            subtype: 'get_usage',
            skip_behaviors: true,
            detached: true,
        }
        let timer: NodeJS.Timeout | undefined
        try {
            const response = await Promise.race([
                this.request(req, this.childStdin),
                new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs) }),
            ])
            if (!response) {
                return {
                    supported: true,
                    initialize: init,
                    usage: null,
                    error: `Claude get_usage timed out after ${timeoutMs}ms`,
                }
            }
            const usage = response.response
            return {
                supported: true,
                initialize: init,
                usage: usage && typeof usage === 'object' ? (usage as SDKUsageResponse) : null,
            }
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            logger.debug('[Claude SDK] getUsage failed:', error)
            return {
                supported: true,
                initialize: init,
                usage: null,
                error: message,
            }
        } finally {
            clearTimeout(timer)
        }
    }

    /**
     * Returns true when this Claude Code subprocess advertises native `side_question_message_v1`.
     */
    async supportsSideQuestion(timeoutMs = 3000): Promise<boolean> {
        if (!this.childStdin) {
            return false
        }
        const init = await this.initialize(timeoutMs)
        return Array.isArray(init?.capabilities) && init.capabilities.includes('side_question_message_v1')
    }

    /**
     * Send an official tool-free, prompt-cache-safe `side_question` control request.
     * Supports multi-turn history, live `control_request_progress` notifications, and cancellation
     * via `control_cancel_request`.
     */
    async sideQuestion(params: {
        question: string
        history?: Array<{ question: string; response: string }>
        signal?: AbortSignal
        onProgress?: (progress: SDKControlRequestProgressMessage) => void
    }): Promise<SDKSideQuestionResult> {
        if (!this.childStdin) {
            throw new ControlRequestError('sideQuestion requires --input-format stream-json', 'unsupported')
        }
        if (params.signal?.aborted) {
            throw new ControlRequestError('Side question cancelled', 'side_question_cancelled')
        }

        const requestId = Math.random().toString(36).substring(2, 15)
        const request: SideQuestionRequest = {
            subtype: 'side_question',
            question: params.question,
            ...(params.history && params.history.length > 0 ? { history: params.history } : {}),
        }
        const sdkRequest: SDKControlRequest = {
            request_id: requestId,
            type: 'control_request',
            request,
        }
        const childStdin = this.childStdin

        return new Promise<SDKSideQuestionResult>((resolve, reject) => {
            let settled = false
            const cleanup = () => {
                this.pendingControlResponses.delete(requestId)
                this.controlProgressListeners.delete(requestId)
                params.signal?.removeEventListener('abort', onAbort)
            }
            const finishResolve = (value: SDKSideQuestionResult) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(value)
            }
            const finishReject = (error: Error) => {
                if (settled) return
                settled = true
                cleanup()
                reject(error)
            }
            const onAbort = () => {
                try {
                    const cancelFrame: ControlCancelRequest = {
                        type: 'control_cancel_request',
                        request_id: requestId,
                    }
                    childStdin.write(JSON.stringify(cancelFrame) + '\n')
                } catch (writeError) {
                    logger.debug('[Claude SDK] failed to write control_cancel_request:', writeError)
                }
                finishReject(new ControlRequestError('Side question cancelled', 'side_question_cancelled'))
            }

            if (params.onProgress) {
                this.controlProgressListeners.set(requestId, params.onProgress)
            }
            params.signal?.addEventListener('abort', onAbort, { once: true })

            this.pendingControlResponses.set(requestId, (response) => {
                if (response.subtype === 'success') {
                    const payload = response.response as { response?: unknown; synthetic?: unknown } | undefined
                    const answer = typeof payload?.response === 'string'
                        ? payload.response
                        : (typeof response.response === 'string' ? response.response : '')
                    finishResolve({
                        response: answer,
                        ...(typeof payload?.synthetic === 'boolean' ? { synthetic: payload.synthetic } : {}),
                    })
                } else {
                    finishReject(new ControlRequestError(
                        response.error || 'Side question failed',
                        response.error_code,
                    ))
                }
            })

            try {
                childStdin.write(JSON.stringify(sdkRequest) + '\n')
            } catch (writeError) {
                finishReject(writeError instanceof Error ? writeError : new Error(String(writeError)))
            }
        })
    }

    /**
     * Ask Claude Code how full the context is. `maxTokens` is the effective window, which honours
     * `/autocompact` and `--autocompact`, so it can differ from the model's own window. Local only
     * (no API call). Best effort: resolves to null on error or timeout (e.g. an older Claude Code build).
     */
    async getContextUsage(timeoutMs = 3000): Promise<SDKContextUsage | null> {
        if (!this.childStdin) {
            throw new Error('getContextUsage requires --input-format stream-json')
        }
        const req: GetContextUsageRequest = { subtype: 'get_context_usage', detail: 'summary' }
        let timer: NodeJS.Timeout | undefined
        try {
            const response = await Promise.race([
                this.request(req, this.childStdin),
                new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs) }),
            ])
            const usage = response?.response as SDKContextUsage | undefined
            return usage && typeof usage === 'object' ? usage : null
        } catch (error) {
            logger.debug('[Claude SDK] getContextUsage failed:', error)
            return null
        } finally {
            clearTimeout(timer)
        }
    }

    /**
     * Send control request to Claude process
     */
    private request(request: ControlRequest, childStdin: Writable): Promise<SDKControlResponse['response']> {
        const requestId = Math.random().toString(36).substring(2, 15)
        const sdkRequest: SDKControlRequest = {
            request_id: requestId,
            type: 'control_request',
            request
        }

        return new Promise((resolve, reject) => {
            this.pendingControlResponses.set(requestId, (response) => {
                if (response.subtype === 'success') {
                    resolve(response)
                } else {
                    reject(new ControlRequestError(response.error || 'Control request failed', response.error_code))
                }
            })

            childStdin.write(JSON.stringify(sdkRequest) + '\n')
        })
    }

    /**
     * Handle incoming control requests for tool permissions
     * Replicates the exact logic from the SDK's handleControlRequest method
     */
    private async handleControlRequest(request: CanUseToolControlRequest): Promise<void> {
        if (!this.childStdin) {
            logDebug('Cannot handle control request - no stdin available')
            return
        }

        const controller = new AbortController()
        this.cancelControllers.set(request.request_id, controller)

        try {
            const response = await this.processControlRequest(request, controller.signal)
            const controlResponse: CanUseToolControlResponse = {
                type: 'control_response',
                response: {
                    subtype: 'success',
                    request_id: request.request_id,
                    response
                }
            }
            this.childStdin.write(JSON.stringify(controlResponse) + '\n')
        } catch (error) {
            const controlErrorResponse: CanUseToolControlResponse = {
                type: 'control_response',
                response: {
                    subtype: 'error',
                    request_id: request.request_id,
                    error: error instanceof Error ? error.message : String(error)
                }
            }
            this.childStdin.write(JSON.stringify(controlErrorResponse) + '\n')
        } finally {
            this.cancelControllers.delete(request.request_id)
        }
    }

    /**
     * Handle control cancel requests
     * Replicates the exact logic from the SDK's handleControlCancelRequest method
     */
    private handleControlCancelRequest(request: ControlCancelRequest): void {
        const controller = this.cancelControllers.get(request.request_id)
        if (controller) {
            controller.abort()
            this.cancelControllers.delete(request.request_id)
        }
    }

    /**
     * Process control requests based on subtype
     * Replicates the exact logic from the SDK's processControlRequest method
     */
    private async processControlRequest(request: CanUseToolControlRequest, signal: AbortSignal): Promise<PermissionResult> {
        if (request.request.subtype === 'can_use_tool') {
            if (!this.canCallTool) {
                throw new Error('canCallTool callback is not provided.')
            }
            return this.canCallTool(request.request.tool_name, request.request.input, {
                signal
            })
        }
        
        throw new Error('Unsupported control request subtype: ' + request.request.subtype)
    }

    /**
     * Cleanup method to abort all pending control requests
     */
    private cleanupControllers(): void {
        for (const [requestId, controller] of this.cancelControllers.entries()) {
            controller.abort()
            this.cancelControllers.delete(requestId)
        }
    }

    private rejectPendingControlResponses(message: string): void {
        this.controlProgressListeners.clear()
        for (const [requestId, handler] of this.pendingControlResponses.entries()) {
            this.pendingControlResponses.delete(requestId)
            handler({
                request_id: requestId,
                subtype: 'error',
                error: message,
            })
        }
    }
}

/**
 * Main query function to interact with Claude Code
 */
export function query(config: {
    prompt: QueryPrompt
    options?: QueryOptions
}): Query {
    const {
        prompt,
        options: {
            allowedTools = [],
            appendSystemPrompt,
            customSystemPrompt,
            cwd,
            disallowedTools = [],
            executable = 'node',
            executableArgs = [],
            maxTurns,
            mcpServers,
            pathToClaudeCodeExecutable = getDefaultClaudeCodePath(),
            permissionMode = 'default',
            continue: continueConversation,
            resume,
            forkSession,
            model,
            effort,
            autoCompactWindow,
            fallbackModel,
            strictMcpConfig,
            allowDangerouslySkipPermissions,
            canCallTool,
            settingsPath
        } = {}
    } = config

    // Set entrypoint if not already set
    if (!process.env.CLAUDE_CODE_ENTRYPOINT) {
        process.env.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
    }

    // Build command arguments
    const args = ['--output-format', 'stream-json', '--verbose']

    if (customSystemPrompt) args.push('--system-prompt', customSystemPrompt)
    if (appendSystemPrompt) args.push('--append-system-prompt', appendSystemPrompt)
    if (maxTurns) args.push('--max-turns', maxTurns.toString())
    if (model) args.push('--model', model)
    if (effort) args.push('--effort', effort)
    if (autoCompactWindow) args.push('--autocompact', String(autoCompactWindow))
    if (canCallTool) {
        if (typeof prompt === 'string') {
            throw new Error('canCallTool callback requires --input-format stream-json. Please set prompt as an AsyncIterable.')
        }
        args.push('--permission-prompt-tool', 'stdio')
    }
    if (continueConversation) args.push('--continue')
    if (resume) args.push('--resume', resume)
    if (forkSession) args.push('--fork-session')
    if (allowedTools.length > 0) args.push('--allowedTools', allowedTools.join(','))
    if (disallowedTools.length > 0) args.push('--disallowedTools', disallowedTools.join(','))
    if (mcpServers && Object.keys(mcpServers).length > 0) {
        args.push('--mcp-config', JSON.stringify({ mcpServers }))
    }
    if (strictMcpConfig) args.push('--strict-mcp-config')
    if (permissionMode) args.push('--permission-mode', permissionMode)
    if (allowDangerouslySkipPermissions) args.push('--allow-dangerously-skip-permissions')
    if (settingsPath) args.push('--settings', settingsPath)

    if (fallbackModel) {
        if (model && fallbackModel === model) {
            throw new Error('Fallback model cannot be the same as the main model. Please specify a different model for fallbackModel option.')
        }
        args.push('--fallback-model', fallbackModel)
    }

    // Handle prompt input
    if (typeof prompt === 'string') {
        args.push('--print', prompt.trim())
    } else {
        args.push('--input-format', 'stream-json')
    }

    // Determine how to spawn Claude Code
    // - If it's a .js/.cjs file → spawn('node', [path, ...args])
    // - If it's just 'claude' command → spawn('claude', args) with shell on Windows
    // - If it's a full path to binary → spawn(path, args)
    const isJsFile = pathToClaudeCodeExecutable.endsWith('.js') || pathToClaudeCodeExecutable.endsWith('.cjs')
    const isCommandOnly = pathToClaudeCodeExecutable === 'claude'
    
    // Validate executable path (skip for command-only mode)
    if (!isCommandOnly && !existsSync(pathToClaudeCodeExecutable)) {
        throw new ReferenceError(`Claude Code executable not found at ${pathToClaudeCodeExecutable}. Is options.pathToClaudeCodeExecutable set?`)
    }

    const spawnCommand = isJsFile ? executable : pathToClaudeCodeExecutable
    const spawnArgs = isJsFile 
        ? [...executableArgs, pathToClaudeCodeExecutable, ...args]
        : args

    // Spawn Claude Code process
    // Use clean env for global claude to avoid local node_modules/.bin taking precedence
    const spawnEnv = isCommandOnly ? getCleanEnv() : process.env
    logDebug(`Spawning Claude Code process: ${spawnCommand} ${spawnArgs.join(' ')} (using ${isCommandOnly ? 'clean' : 'normal'} env)`)

    const child = spawn(spawnCommand, spawnArgs, {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Note: `signal` intentionally omitted – the abort signal is handled
        // by the explicit listener below so that callers can send an SDK
        // interrupt() control-request *before* the process is killed.
        env: spawnEnv,
        // Use shell on Windows for global binaries and command-only mode
        shell: !isJsFile && process.platform === 'win32'
    }) as ChildProcessWithoutNullStreams

    // Handle stdin
    let childStdin: Writable | null = null
    if (typeof prompt === 'string') {
        child.stdin.end()
    } else {
        streamToStdin(prompt, child.stdin, config.options?.abort)
        childStdin = child.stdin
        // A write after Claude exits (e.g. the answer to a permission prompt it no longer waits for)
        // fails with EPIPE as an 'error' event; unhandled, that would take Happy down with it
        child.stdin.on('error', (error) => logger.debug(`[Claude SDK] stdin write failed: ${error.message}`))
    }

    // Capture stderr for diagnostics and error reporting
    const stderrChunks: string[] = []
    child.stderr.on('data', (data) => {
        const text = data.toString().trim()
        if (text) {
            logger.debug(`[Claude SDK] stderr: ${text}`)
            stderrChunks.push(text)
        }
    })

    // Track whether the child process has actually exited (child.killed only
    // indicates whether a kill signal was *sent*, not whether the process died).
    let exited = false
    child.on('close', () => { exited = true })

    // Setup cleanup – SIGTERM first, escalate to SIGKILL after 3 seconds
    const cleanup = () => {
        if (exited) return
        child.kill('SIGTERM')

        const killTimer = setTimeout(() => {
            if (!exited) {
                logDebug('Process did not exit after SIGTERM, sending SIGKILL')
                child.kill('SIGKILL')
            }
        }, 3000)
        killTimer.unref()
    }

    // If the abort signal already fired before we registered, clean up immediately.
    if (config.options?.abort?.aborted) {
        cleanup()
    } else {
        config.options?.abort?.addEventListener('abort', cleanup)
    }
    process.on('exit', cleanup)

    // Handle process exit
    const processExitPromise = new Promise<void>((resolve) => {
        child.on('close', (code) => {
            if (config.options?.abort?.aborted) {
                query.setError(new AbortError('Claude Code process aborted by user'))
            }
            if (code !== 0) {
                const stderrOutput = stderrChunks.join('\n')
                const errorMsg = stderrOutput
                    ? `Claude Code process exited with code ${code}: ${stderrOutput}`
                    : `Claude Code process exited with code ${code}`
                query.setError(new Error(errorMsg))
            } else {
                resolve()
            }
        })
    })

    // Create query instance
    const query = new Query(childStdin, child.stdout, processExitPromise, canCallTool)

    // Handle process errors
    child.on('error', (error) => {
        if (config.options?.abort?.aborted) {
            query.setError(new AbortError('Claude Code process aborted by user'))
        } else {
            query.setError(new Error(`Failed to spawn Claude Code process: ${error.message}`))
        }
    })

    // Cleanup on exit
    processExitPromise.finally(() => {
        cleanup()
        config.options?.abort?.removeEventListener('abort', cleanup)
        if (process.env.CLAUDE_SDK_MCP_SERVERS) {
            delete process.env.CLAUDE_SDK_MCP_SERVERS
        }
    })

    return query
}
