import axios from 'axios'
import { randomUUID } from 'node:crypto'
import { logger } from '@/ui/logger'
import type { Expo, ExpoPushMessage } from 'expo-server-sdk'

function isExpoPushToken(token: unknown): boolean {
    return typeof token === 'string' && (
        ((token.startsWith('ExponentPushToken[') || token.startsWith('ExpoPushToken[')) && token.endsWith(']'))
        || /^[a-z\d]{8}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{4}-[a-z\d]{12}$/i.test(token)
    )
}
import { shouldSuppressScheduledTaskCompletionPush } from '@/scheduledTasks/bootstrap'
import { delay } from '@/utils/time'

const PUSH_CAPABILITIES = 'doopush-relay-v1'

// Notification categories the iOS app registers; their actions (allow, deny, reply...) are
// answered natively by the app, so they also work from the watch with the app not running
export const PUSH_CATEGORY_PERMISSION = 'happy.permission'
export const PUSH_CATEGORY_READY = 'happy.ready'

// Tools whose permission is an answer only the app's own UI can give: a question's choices, a plan's review
const TOOLS_ANSWERED_IN_APP = new Set(['AskUserQuestion', 'ask_user_question', 'ExitPlanMode', 'exit_plan_mode'])

/** The category of a push by what its data is about, or none for a push that has no actions */
export function pushCategoryOf(data: Record<string, any> | undefined): string | undefined {
    if (typeof data?.sessionId !== 'string') {
        return undefined
    }
    if (data.type === 'permission_request') {
        return typeof data.requestId === 'string' && !TOOLS_ANSWERED_IN_APP.has(data.tool)
            ? PUSH_CATEGORY_PERMISSION
            : undefined
    }
    if (data.type === 'ready') {
        return PUSH_CATEGORY_READY
    }
    return undefined
}

export interface PushToken {
    id: string
    token: string
    provider?: 'expo' | 'doopush'
    createdAt: number
    updatedAt: number
}

export function partitionPushTokens(tokens: PushToken[]): {
    expoTokens: PushToken[]
    dooPushTokens: PushToken[]
} {
    return {
        expoTokens: tokens.filter(({ token, provider }) =>
            provider === 'expo' || (!provider && isExpoPushToken(token))
        ),
        dooPushTokens: tokens.filter(({ token, provider }) =>
            provider === 'doopush' || (!provider && !isExpoPushToken(token))
        ),
    }
}

const COMPLETION_CHECK_RETRY_DELAYS_MS = [1_000, 3_000] as const
const COMPLETION_CHECK_TIMEOUT_MS = 10_000
const DOOPUSH_RETRY_DELAYS_MS = [1_000, 3_000] as const
const RETRYABLE_DOOPUSH_STATUSES = new Set([502, 503, 504])

interface DooPushSendResult {
    accepted: boolean
    duplicate: boolean
    deviceCount: number
    attempts: number
    status?: number
}

export interface PushSendOptions {
    /** Bypass per-session Do Not Disturb mute checks (e.g. explicit `happy notify` alerts). */
    bypassMute?: boolean
}

export interface PushSendResult {
    attempted: boolean
    suppressed: boolean
    expoCount: number
    dooPushDeviceCount: number
    dooPushAccepted: boolean | null
}

export interface InboxNoticeRequest {
    title?: string
    message: string
    urgency?: 'normal' | 'urgent'
    repeatKey?: string
    push?: boolean
    sessionId?: string
    sessionName?: string
    messageId?: string
    messageSeq?: number
    messageLocalId?: string
    allowMissingFeedEndpoint?: boolean
}

export interface InboxNoticeResult {
    noticeId: string | null
    sessionId?: string
    messageId?: string
    messageSeq?: number
    messageLocalId?: string
    title: string
    message: string
    urgency: 'normal' | 'urgent'
    pushSent: boolean
    createdAt: number
}

export interface InboxNoticeAnchor {
    messageId?: string
    messageSeq?: number
    messageLocalId?: string
}

export function normalizeInboxNoticeAnchor(anchor: InboxNoticeAnchor): InboxNoticeAnchor {
    const messageId = anchor.messageId?.trim() || undefined
    const messageSeq = typeof anchor.messageSeq === 'number'
        && Number.isInteger(anchor.messageSeq)
        && anchor.messageSeq >= 0
        ? anchor.messageSeq
        : undefined
    const messageLocalId = anchor.messageLocalId?.trim() || undefined
    return {
        ...(messageId ? { messageId } : {}),
        ...(messageSeq !== undefined ? { messageSeq } : {}),
        ...(messageLocalId ? { messageLocalId } : {}),
    }
}


export class PushNotificationClient {
    private readonly token: string
    private readonly baseUrl: string
    private expo: Expo | null = null
    private readonly completionChecks = new Map<string, Promise<void>>()
    private readonly sessionMuteCheckers = new Map<string, () => boolean>()
    private readonly sessionCompletionPushSuppressors = new Map<string, () => boolean>()

    constructor(token: string, baseUrl: string = 'https://api.happy-next.com') {
        this.token = token
        this.baseUrl = baseUrl
    }

    private async getExpo(): Promise<Expo> {
        if (!this.expo) {
            const { Expo: ExpoCtor } = await import('expo-server-sdk')
            this.expo = new ExpoCtor()
        }
        return this.expo
    }

    registerSessionMuteChecker(sessionId: string, isMuted: () => boolean): void {
        this.sessionMuteCheckers.set(sessionId, isMuted)
    }

    unregisterSessionMuteChecker(sessionId: string): void {
        this.sessionMuteCheckers.delete(sessionId)
    }

    isSessionMuted(sessionId: string | null | undefined): boolean {
        if (!sessionId) {
            return false
        }
        return this.sessionMuteCheckers.get(sessionId)?.() ?? false
    }

    registerSessionCompletionPushSuppressor(sessionId: string, shouldSuppress: () => boolean): void {
        this.sessionCompletionPushSuppressors.set(sessionId, shouldSuppress)
    }

    unregisterSessionCompletionPushSuppressor(sessionId: string): void {
        this.sessionCompletionPushSuppressors.delete(sessionId)
    }

    private shouldSuppressSessionCompletionPush(sessionId: string | null | undefined): boolean {
        if (!sessionId) {
            return false
        }
        return this.sessionCompletionPushSuppressors.get(sessionId)?.() ?? false
    }

    /**
     * Fetch all push tokens for the authenticated user
     */
    async fetchPushTokens(): Promise<PushToken[]> {
        try {
            const response = await axios.get<{ tokens: PushToken[] }>(
                `${this.baseUrl}/v1/push-tokens`,
                {
                    headers: {
                        'Authorization': `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                        'X-Happy-Push-Capabilities': PUSH_CAPABILITIES,
                    }
                }
            )

            logger.debug(`Fetched ${response.data.tokens.length} push tokens`)
            
            // Log token information
            response.data.tokens.forEach((token, index) => {
                logger.debug(`[PUSH] Token ${index + 1}: id=${token.id}, created=${new Date(token.createdAt).toISOString()}, updated=${new Date(token.updatedAt).toISOString()}`)
            })
            
            return response.data.tokens
        } catch (error) {
            logger.debug('[PUSH] [ERROR] Failed to fetch push tokens:', error)
            throw new Error(`Failed to fetch push tokens: ${error instanceof Error ? error.message : 'Unknown error'}`)
        }
    }

    private async sendDooPushNotifications(
        title: string,
        body: string,
        data: Record<string, any> | undefined,
        badge: number,
        category: string | undefined
    ): Promise<DooPushSendResult> {
        const idempotencyKey = randomUUID()
        for (let attempt = 0; attempt <= DOOPUSH_RETRY_DELAYS_MS.length; attempt++) {
            try {
                const response = await axios.post<{
                    accepted: boolean
                    duplicate: boolean
                    deviceCount: number
                    state?: 'processing'
                }>(
                    `${this.baseUrl}/v1/push/send`,
                    { idempotencyKey, title, body, data, badge, ...(category && { category }) },
                    {
                        headers: {
                            'Authorization': `Bearer ${this.token}`,
                            'Content-Type': 'application/json'
                        },
                        timeout: 20_000
                    }
                )
                if (!response.data.accepted) {
                    if (attempt === DOOPUSH_RETRY_DELAYS_MS.length) {
                        return {
                            accepted: false,
                            duplicate: response.data.duplicate,
                            deviceCount: response.data.deviceCount,
                            attempts: attempt + 1,
                            status: response.status,
                        }
                    }
                    const retryDelay = DOOPUSH_RETRY_DELAYS_MS[attempt]
                    logger.debug(`[PUSH] DooPush relay is still processing; retrying in ${retryDelay}ms`)
                    await delay(retryDelay)
                    continue
                }
                return {
                    accepted: true,
                    duplicate: response.data.duplicate,
                    deviceCount: response.data.deviceCount,
                    attempts: attempt + 1,
                }
            } catch (error) {
                const status = axios.isAxiosError(error) ? error.response?.status : undefined
                const retryable = status === undefined || RETRYABLE_DOOPUSH_STATUSES.has(status)
                if (!retryable || attempt === DOOPUSH_RETRY_DELAYS_MS.length) {
                    return {
                        accepted: false,
                        duplicate: false,
                        deviceCount: 0,
                        attempts: attempt + 1,
                        status,
                    }
                }

                const retryDelay = DOOPUSH_RETRY_DELAYS_MS[attempt]
                logger.debug(`[PUSH] DooPush relay failed; retrying in ${retryDelay}ms`, error)
                await delay(retryDelay)
            }
        }

        return { accepted: false, duplicate: false, deviceCount: 0, attempts: 1 }
    }

    /**
     * Send push notification via Expo Push API with retry
     * @param messages - Array of push messages to send
     */
    async sendPushNotifications(messages: ExpoPushMessage[]): Promise<void> {
        logger.debug(`Sending ${messages.length} push notifications`)

        // Filter out invalid push tokens
        const validMessages = messages.filter(message => {
            if (Array.isArray(message.to)) {
                return message.to.every(token => isExpoPushToken(token))
            }
            return isExpoPushToken(message.to)
        })

        if (validMessages.length === 0) {
            logger.debug('No valid Expo push tokens found')
            return
        }

        const expo = await this.getExpo()

        // Create chunks to respect Expo's rate limits
        const chunks = expo.chunkPushNotifications(validMessages)

        for (const chunk of chunks) {
            // Retry with exponential backoff for 5 minutes
            const startTime = Date.now()
            const timeout = 300000 // 5 minutes
            let attempt = 0
            
            while (true) {
                try {
                    const ticketChunk = await expo.sendPushNotificationsAsync(chunk)
                    
                    // Log any errors but don't throw
                    const errors = ticketChunk.filter(ticket => ticket.status === 'error')
                    if (errors.length > 0) {
                        const errorDetails = errors.map(e => ({ message: e.message, details: e.details }))
                        logger.debug('[PUSH] Some notifications failed:', errorDetails)
                    }
                    
                    // If all notifications failed, throw to trigger retry
                    if (errors.length === ticketChunk.length) {
                        throw new Error('All push notifications in chunk failed')
                    }
                    
                    // Success - break out of retry loop
                    break
                } catch (error) {
                    const elapsed = Date.now() - startTime
                    if (elapsed >= timeout) {
                        logger.debug('[PUSH] Timeout reached after 5 minutes, giving up on chunk')
                        break
                    }
                    
                    // Calculate exponential backoff delay
                    attempt++
                    const delay = Math.min(1000 * Math.pow(2, attempt), 30000) // Max 30 seconds between retries
                    const remainingTime = timeout - elapsed
                    const waitTime = Math.min(delay, remainingTime)
                    
                    if (waitTime > 0) {
                        logger.debug(`[PUSH] Retrying in ${waitTime}ms (attempt ${attempt})`)
                        await new Promise(resolve => setTimeout(resolve, waitTime))
                    }
                }
            }
        }

        logger.debug(`Push notifications sent successfully`)
    }

    /**
     * Increment the badge count on the server and return the new value
     */
    private async incrementBadgeCount(): Promise<number> {
        try {
            const response = await axios.post<{ badgeCount: number }>(
                `${this.baseUrl}/v1/badge/increment`,
                {},
                {
                    headers: {
                        'Authorization': `Bearer ${this.token}`,
                        'Content-Type': 'application/json'
                    }
                }
            )
            return response.data.badgeCount
        } catch (error) {
            logger.debug('[PUSH] Failed to increment badge count:', error)
            return 1 // Fallback to 1 if server is unreachable
        }
    }

    /**
     * Send a push notification to all registered devices for the user and await delivery.
     */
    async sendToAllDevicesAsync(
        title: string,
        body: string,
        data?: Record<string, any>,
        opts?: PushSendOptions,
    ): Promise<PushSendResult> {
        const sessionId = typeof data?.sessionId === 'string' ? data.sessionId : null
        const bypassMute = opts?.bypassMute === true || data?.bypassMute === true
        if (!bypassMute && this.isSessionMuted(sessionId)) {
            logger.debug(`[PUSH] Suppressing push notification for muted session ${sessionId}`)
            return {
                attempted: false,
                suppressed: true,
                expoCount: 0,
                dooPushDeviceCount: 0,
                dooPushAccepted: null,
            }
        }
        logger.debug(`[PUSH] sendToAllDevices called with title: "${title}", body: "${body}"`)

        try {
            // Fetch push tokens and increment badge count in parallel
            logger.debug('[PUSH] Fetching push tokens and incrementing badge...')
            const [tokens, badgeCount] = await Promise.all([
                this.fetchPushTokens(),
                this.incrementBadgeCount()
            ])
            logger.debug(`[PUSH] Fetched ${tokens.length} push tokens, badge: ${badgeCount}`)

            // Log token details for debugging
            tokens.forEach((token, index) => {
                logger.debug(`[PUSH] Using token ${index + 1}: id=${token.id}`)
            })

            if (tokens.length === 0) {
                logger.debug('No push tokens found for user')
                return {
                    attempted: true,
                    suppressed: false,
                    expoCount: 0,
                    dooPushDeviceCount: 0,
                    dooPushAccepted: null,
                }
            }

            const { expoTokens, dooPushTokens } = partitionPushTokens(tokens)
            const category = pushCategoryOf(data)

            const expoMessages: ExpoPushMessage[] = expoTokens.map((token, index) => {
                logger.debug(`[PUSH] Creating Expo message ${index + 1}`)
                return {
                    to: token.token,
                    title,
                    body,
                    data,
                    channelId: 'default',
                    sound: 'default',
                    priority: 'high',
                    badge: badgeCount,
                    ...(category && { categoryId: category })
                }
            })

            logger.debug(`[PUSH] Sending ${expoMessages.length} Expo and ${dooPushTokens.length} DooPush notifications...`)
            const [, dooPushResult] = await Promise.all([
                this.sendPushNotifications(expoMessages),
                dooPushTokens.length > 0
                    ? this.sendDooPushNotifications(title, body, data, badgeCount, category)
                    : Promise.resolve(null)
            ])
            if (dooPushResult && !dooPushResult.accepted) {
                const status = dooPushResult.status ? ` (HTTP ${dooPushResult.status})` : ''
                if (expoTokens.length > 0) {
                    logger.debug(`[PUSH] Push notifications completed with DooPush relay failure${status}`)
                } else {
                    logger.debug(`[PUSH] Push notifications failed: DooPush relay unavailable${status}`)
                }
            } else {
                logger.debug('[PUSH] Push notifications sent successfully')
            }

            return {
                attempted: true,
                suppressed: false,
                expoCount: expoMessages.length,
                dooPushDeviceCount: dooPushResult?.deviceCount ?? 0,
                dooPushAccepted: dooPushResult ? dooPushResult.accepted : null,
            }
        } catch (error) {
            logger.debug('[PUSH] Error sending to all devices:', error)
            return {
                attempted: true,
                suppressed: false,
                expoCount: 0,
                dooPushDeviceCount: 0,
                dooPushAccepted: false,
            }
        }
    }

    /**
     * Send a push notification to all registered devices for the user
     * @param title - Notification title
     * @param body - Notification body
     * @param data - Additional data to send with the notification
     */
    sendToAllDevices(
        title: string,
        body: string,
        data?: Record<string, any>,
        opts?: PushSendOptions,
    ): void {
        void this.sendToAllDevicesAsync(title, body, data, opts)
    }

    /**
     * Post an explicit Inbox notice and optionally send a penetrating push alert
     * that bypasses per-session Do Not Disturb.
     */
    async sendInboxNotice(req: InboxNoticeRequest): Promise<InboxNoticeResult> {
        const urgency: 'normal' | 'urgent' = req.urgency === 'urgent' ? 'urgent' : 'normal'
        const sessionName = req.sessionName?.trim() || undefined
        const title = (req.title?.trim() || sessionName || 'Happy Next').slice(0, 200)
        const message = req.message.trim().slice(0, 4000)
        const push = req.push !== false
        const repeatKey = req.repeatKey?.trim() || undefined
        const { messageId, messageSeq, messageLocalId } = normalizeInboxNoticeAnchor(req)

        let noticeId: string | null = null
        let createdAt = Date.now()

        try {
            const response = await axios.post<{ item?: { id: string; createdAt: number } }>(
                `${this.baseUrl}/v1/feed/notice`,
                {
                    title,
                    text: message,
                    ...(repeatKey ? { repeatKey } : {}),
                    badge: true,
                    meta: {
                        source: 'cli',
                        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
                        ...(sessionName ? { sessionName } : {}),
                        ...(messageId ? { messageId } : {}),
                        ...(messageSeq !== undefined ? { messageSeq } : {}),
                        ...(messageLocalId ? { messageLocalId } : {}),
                        urgency,
                        notifyDesktop: push,
                        ...(req.sessionId
                            ? {
                                links: [{
                                    label: sessionName ? `Open session: ${sessionName}` : 'Open session',
                                    url: `/session/${encodeURIComponent(req.sessionId)}`,
                                }],
                            }
                            : {}),
                    },
                },
                {
                    headers: {
                        'Authorization': `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: 15_000,
                },
            )
            noticeId = response.data?.item?.id ?? null
            createdAt = response.data?.item?.createdAt ?? createdAt
            if (!noticeId && !req.allowMissingFeedEndpoint) {
                throw new Error('Server did not return a created notice ID.')
            }
        } catch (error) {
            const status = axios.isAxiosError(error) ? error.response?.status : undefined
            if (!(req.allowMissingFeedEndpoint && status === 404)) {
                throw error
            }
        }

        let pushSent = false
        if (push) {
            try {
                const pushResult = await this.sendToAllDevicesAsync(
                    title,
                    message.slice(0, 2000),
                    {
                        type: noticeId ? 'inbox_notice' : 'cli_notify',
                        ...(noticeId ? { noticeId } : {}),
                        ...(req.sessionId ? { sessionId: req.sessionId } : {}),
                        bypassMute: true,
                        urgency,
                        source: 'cli',
                        timestamp: createdAt,
                    },
                    { bypassMute: true },
                )
                pushSent = pushResult.attempted
                    && !pushResult.suppressed
                    && (pushResult.expoCount > 0 || pushResult.dooPushAccepted === true)
            } catch (error) {
                logger.debug('[NOTIFY] Best-effort mobile push failed after creating inbox notice:', error)
            }
        }

        return {
            noticeId,
            ...(req.sessionId ? { sessionId: req.sessionId } : {}),
            ...(messageId ? { messageId } : {}),
            ...(messageSeq !== undefined ? { messageSeq } : {}),
            ...(messageLocalId ? { messageLocalId } : {}),
            title,
            message,
            urgency,
            pushSent,
            createdAt,
        }
    }

    /**
     * Best-effort update of an Inbox notice's target message anchor (e.g. upgrading
     * an in-flight notice to point to the turn's final assistant reply once flushed).
     */
    async updateInboxNoticeAnchor(noticeId: string, anchor: InboxNoticeAnchor): Promise<boolean> {
        const trimmedNoticeId = noticeId.trim()
        const normalized = normalizeInboxNoticeAnchor(anchor)
        if (!trimmedNoticeId || Object.keys(normalized).length === 0) {
            return false
        }
        try {
            await axios.patch(
                `${this.baseUrl}/v1/feed/${encodeURIComponent(trimmedNoticeId)}/anchor`,
                normalized,
                {
                    headers: {
                        'Authorization': `Bearer ${this.token}`,
                        'Content-Type': 'application/json',
                    },
                    timeout: 10_000,
                },
            )
            return true
        } catch (error) {
            logger.debug('[NOTIFY] Best-effort inbox notice anchor update failed:', error)
            return false
        }
    }

    /**
     * Send the normal ready notification after confirming that this session
     * has no active delegated runs/tasks.
     *
     * Activity lookup is fail-closed. A bounded retry gives a transient server
     * failure a chance to recover without leaving an unbounded timer/request
     * alive or permanently suppressing later, independent controller turns.
     */
    sendCompletionToAllDevices(title: string, body: string, completionData?: Record<string, any>): void {
        const sessionId = typeof completionData?.sessionId === 'string' ? completionData.sessionId : null
        if (this.isSessionMuted(sessionId)) {
            logger.debug(`[PUSH] Suppressing completion notification for muted session ${sessionId}`)
            return
        }
        if (shouldSuppressScheduledTaskCompletionPush()) {
            logger.debug('[PUSH] Suppressing scheduled task completion notification per notifyPolicy')
            return
        }
        if (this.shouldSuppressSessionCompletionPush(sessionId)) {
            logger.debug(`[PUSH] Suppressing completion notification for self-dismissed turn in session ${sessionId}`)
            return
        }

        // Marks the push as a finished turn, so it carries the reply action
        const data: Record<string, any> | undefined = completionData ? { ...completionData, type: 'ready' } : undefined

        const controllerSessionId = typeof data?.sessionId === 'string' ? data.sessionId : null
        if (!controllerSessionId) {
            this.sendToAllDevices(title, body, data)
            return
        }

        const previous = this.completionChecks.get(controllerSessionId) ?? Promise.resolve()
        const check = previous
            .catch(() => undefined)
            .then(() => this.checkCompletionAndSend(
                controllerSessionId,
                title,
                body,
                data,
            ))
            .finally(() => {
                if (this.completionChecks.get(controllerSessionId) === check) {
                    this.completionChecks.delete(controllerSessionId)
                }
            })
        this.completionChecks.set(controllerSessionId, check)
    }

    private async checkCompletionAndSend(
        controllerSessionId: string,
        title: string,
        body: string,
        data?: Record<string, any>,
    ): Promise<void> {
        for (let attempt = 0; attempt <= COMPLETION_CHECK_RETRY_DELAYS_MS.length; attempt++) {
            try {
                const response = await axios.get<{
                    ok?: boolean
                    data?: { activity?: unknown }
                }>(
                    `${this.baseUrl}/v1/orchestrator/activity`,
                    {
                        params: { controllerSessionId },
                        headers: {
                            'Authorization': `Bearer ${this.token}`,
                            'Content-Type': 'application/json',
                        },
                        timeout: COMPLETION_CHECK_TIMEOUT_MS,
                    },
                )

                const activity = response.data?.data?.activity
                if (response.data?.ok !== true || !activity || typeof activity !== 'object' || Array.isArray(activity)) {
                    throw new Error('Invalid orchestrator activity response')
                }

                if (Object.keys(activity).length > 0) {
                    logger.debug('[PUSH] Suppressing completion notification while delegated work is active')
                    return
                }

                // Do not use totalRunCount here: completed delegated history
                // must not suppress a later ordinary controller turn.
                this.sendToAllDevices(title, body, data)
                return
            } catch (error) {
                if (attempt >= COMPLETION_CHECK_RETRY_DELAYS_MS.length) {
                    logger.debug('[PUSH] Activity lookup failed; suppressing completion notification', error)
                    return
                }
                const delayMs = COMPLETION_CHECK_RETRY_DELAYS_MS[attempt]
                logger.debug(`[PUSH] Activity lookup failed; retrying in ${delayMs}ms`, error)
                await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
            }
        }
    }
}
