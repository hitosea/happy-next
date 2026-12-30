import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'

const { mockGet, mockPost, mockPatch, mockDebug } = vi.hoisted(() => ({
    mockGet: vi.fn(),
    mockPost: vi.fn(),
    mockPatch: vi.fn(),
    mockDebug: vi.fn(),
}))

vi.mock('axios', () => ({
    default: {
        get: mockGet,
        post: mockPost,
        patch: mockPatch,
        isAxiosError: (error: unknown) => Boolean(
            error && typeof error === 'object' && 'isAxiosError' in error
        ),
    },
}))

vi.mock('@/ui/logger', () => ({
    logger: {
        debug: mockDebug,
    },
}))

import { partitionPushTokens, pushCategoryOf, PushNotificationClient } from './pushNotifications'

describe('partitionPushTokens', () => {
    it('uses provider metadata and falls back to legacy token detection', () => {
        const result = partitionPushTokens([
            { id: '1', token: 'raw-token', provider: 'expo', createdAt: 1, updatedAt: 1 },
            { id: '2', token: 'ExpoPushToken[value]', provider: 'doopush', createdAt: 1, updatedAt: 1 },
            { id: '3', token: 'ExponentPushToken[legacy]', createdAt: 1, updatedAt: 1 },
            { id: '4', token: 'legacy-native-token', createdAt: 1, updatedAt: 1 },
        ])

        expect(result.expoTokens.map(({ id }) => id)).toEqual(['1', '3'])
        expect(result.dooPushTokens.map(({ id }) => id)).toEqual(['2', '4'])
    })
})

describe('pushCategoryOf', () => {
    it('makes a permission request actionable', () => {
        expect(pushCategoryOf({ sessionId: 's', requestId: 'r', tool: 'Bash', type: 'permission_request' })).toBe('happy.permission')
    })

    it('leaves questions and plans to the app', () => {
        expect(pushCategoryOf({ sessionId: 's', requestId: 'r', tool: 'AskUserQuestion', type: 'permission_request' })).toBeUndefined()
        expect(pushCategoryOf({ sessionId: 's', requestId: 'r', tool: 'ExitPlanMode', type: 'permission_request' })).toBeUndefined()
    })

    it('lets a ready notification be replied to', () => {
        expect(pushCategoryOf({ sessionId: 's', type: 'ready' })).toBe('happy.ready')
    })

    it('has no category without a session', () => {
        expect(pushCategoryOf({ type: 'ready' })).toBeUndefined()
        expect(pushCategoryOf(undefined)).toBeUndefined()
    })
})

describe('PushNotificationClient completion notifications', () => {
    let client: PushNotificationClient
    let send: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
        vi.useFakeTimers()
        mockGet.mockReset()
        mockPost.mockReset()
        mockPatch.mockReset()
        mockDebug.mockReset()
        client = new PushNotificationClient('token', 'http://server')
        send = vi.spyOn(client, 'sendToAllDevices').mockImplementation(() => undefined)
    })

    it('advertises DooPush relay support when fetching tokens', async () => {
        mockGet.mockResolvedValue({ data: { tokens: [] } })

        await client.fetchPushTokens()

        expect(mockGet).toHaveBeenCalledWith(
            'http://server/v1/push-tokens',
            expect.objectContaining({
                headers: expect.objectContaining({
                    'X-Happy-Push-Capabilities': 'doopush-relay-v1',
                }),
            }),
        )
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it('suppresses completion while an associated run/task is active', async () => {
        mockGet.mockResolvedValue({
            data: { ok: true, data: { activity: { run1: ['task1'] } } },
        })

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)

        expect(mockGet).toHaveBeenCalledTimes(1)
        expect(send).not.toHaveBeenCalled()
    })

    it('uses the real sendToAllDevices entry point after all delegated work is terminal', async () => {
        mockGet
            .mockResolvedValueOnce({
                data: { ok: true, data: { activity: { run1: ['task1'] }, totalRunCount: 1 } },
            })
            .mockResolvedValueOnce({
                data: { ok: true, data: { activity: {}, totalRunCount: 1 } },
            })

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)
        expect(send).not.toHaveBeenCalled()

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)

        expect(send).toHaveBeenCalledWith('Ready', 'Waiting', { sessionId: 'controller-1', type: 'ready' })
    })

    it('still sends an ordinary ready notification after delegated run history exists', async () => {
        mockGet.mockResolvedValue({
            data: { ok: true, data: { activity: {}, totalRunCount: 9 } },
        })

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)

        expect(send).toHaveBeenCalledTimes(1)
    })

    it('retries a transient activity lookup failure a bounded number of times', async () => {
        mockGet
            .mockRejectedValueOnce(new Error('temporary'))
            .mockResolvedValueOnce({ data: { ok: true, data: { activity: {} } } })

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)
        expect(mockGet).toHaveBeenCalledTimes(1)
        expect(send).not.toHaveBeenCalled()

        await vi.advanceTimersByTimeAsync(1_000)
        expect(mockGet).toHaveBeenCalledTimes(2)
        expect(send).toHaveBeenCalledTimes(1)
    })

    it('fails closed after bounded retries when activity lookup is permanently unavailable', async () => {
        mockGet.mockRejectedValue(new Error('offline'))

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)
        await vi.advanceTimersByTimeAsync(1_000)
        await vi.advanceTimersByTimeAsync(3_000)

        expect(mockGet).toHaveBeenCalledTimes(3)
        expect(send).not.toHaveBeenCalled()
        expect((client as any).completionChecks.size).toBe(0)

        mockGet.mockResolvedValueOnce({ data: { ok: true, data: { activity: {} } } })
        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'controller-1' })
        await vi.advanceTimersByTimeAsync(0)

        expect(mockGet).toHaveBeenCalledTimes(4)
        expect(send).toHaveBeenCalledTimes(1)
    })

    it('relays one logical notification without exposing device tokens', async () => {
        mockPost.mockResolvedValueOnce({
            data: { accepted: true, duplicate: false, deviceCount: 1 },
        })

        const result = await (client as any).sendDooPushNotifications(
            'Ready',
            'Waiting',
            { sessionId: 'session-1' },
            3,
        )

        expect(mockPost).toHaveBeenCalledWith(
            'http://server/v1/push/send',
            expect.objectContaining({
                idempotencyKey: expect.any(String),
                title: 'Ready',
                body: 'Waiting',
                data: { sessionId: 'session-1' },
                badge: 3,
            }),
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: 'Bearer token' }),
            }),
        )
        expect(mockPost.mock.calls[0][1]).not.toHaveProperty('token')
        expect(result).toEqual({
            accepted: true,
            duplicate: false,
            deviceCount: 1,
            attempts: 1,
        })
    })

    it('retries transient relay failures with the same idempotency key', async () => {
        const transientError = Object.assign(new Error('temporary'), {
            isAxiosError: true,
            response: { status: 502 },
        })
        mockPost
            .mockRejectedValueOnce(transientError)
            .mockResolvedValueOnce({
                data: { accepted: true, duplicate: true, deviceCount: 2 },
            })

        const pending = (client as any).sendDooPushNotifications('Ready', 'Waiting', undefined, 2)
        await vi.advanceTimersByTimeAsync(1_000)
        const result = await pending

        expect(mockPost).toHaveBeenCalledTimes(2)
        expect(mockPost.mock.calls[0][1].idempotencyKey).toBe(
            mockPost.mock.calls[1][1].idempotencyKey,
        )
        expect(result).toEqual({
            accepted: true,
            duplicate: true,
            deviceCount: 2,
            attempts: 2,
        })
    })

    it('does not treat an in-flight idempotent request as successful', async () => {
        mockPost.mockResolvedValue({
            status: 202,
            data: {
                accepted: false,
                duplicate: true,
                state: 'processing',
                deviceCount: 2,
            },
        })

        const pending = (client as any).sendDooPushNotifications('Ready', 'Waiting', undefined, 2)
        await vi.advanceTimersByTimeAsync(1_000)
        await vi.advanceTimersByTimeAsync(3_000)
        const result = await pending

        expect(mockPost).toHaveBeenCalledTimes(3)
        expect(result).toEqual({
            accepted: false,
            duplicate: true,
            deviceCount: 2,
            attempts: 3,
            status: 202,
        })
    })

    it('does not retry permanent relay failures', async () => {
        mockPost.mockRejectedValueOnce(Object.assign(new Error('not found'), {
            isAxiosError: true,
            response: { status: 404 },
        }))

        const result = await (client as any).sendDooPushNotifications(
            'Ready',
            'Waiting',
            undefined,
            2,
        )

        expect(mockPost).toHaveBeenCalledTimes(1)
        expect(result).toEqual(expect.objectContaining({
            accepted: false,
            attempts: 1,
            status: 404,
        }))
    })

    it('does not report success when the only delivery path fails', async () => {
        send.mockRestore()
        mockGet.mockResolvedValue({
            data: {
                tokens: [
                    { id: '1', token: 'native-token', provider: 'doopush', createdAt: 1, updatedAt: 1 },
                ],
            },
        })
        mockPost
            .mockResolvedValueOnce({ data: { badgeCount: 1 } })
            .mockRejectedValueOnce(Object.assign(new Error('not found'), {
                isAxiosError: true,
                response: { status: 404 },
            }))

        client.sendToAllDevices('Ready', 'Waiting')
        await vi.advanceTimersByTimeAsync(0)

        expect(mockDebug).toHaveBeenCalledWith(
            '[PUSH] Push notifications failed: DooPush relay unavailable (HTTP 404)',
        )
        expect(mockDebug).not.toHaveBeenCalledWith('[PUSH] Push notifications sent successfully')
    })

    it.each([
        '../claude/claudeRemoteLauncher.ts',
        '../codex/runCodex.ts',
        '../gemini/runGemini.ts',
    ])('keeps the provider ready entry point on delegated-aware completion: %s', (relativePath) => {
        const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8')

        expect(source).toContain('.sendCompletionToAllDevices(')
    })

    it('suppresses both permission and completion pushes when a session is muted and resumes when unmuted', async () => {
        send.mockRestore()
        let muted = true
        client.registerSessionMuteChecker('muted-session-1', () => muted)

        client.sendToAllDevices('Permission Request', 'Claude wants to Bash', {
            sessionId: 'muted-session-1',
            requestId: 'req-1',
            tool: 'Bash',
            type: 'permission_request',
        })
        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'muted-session-1' })
        await vi.advanceTimersByTimeAsync(0)

        expect(mockGet).not.toHaveBeenCalled()
        expect(mockPost).not.toHaveBeenCalled()

        muted = false
        mockGet.mockResolvedValue({
            data: {
                tokens: [
                    { id: '1', token: 'native-token', provider: 'doopush', createdAt: 1, updatedAt: 1 },
                ],
            },
        })
        mockPost
            .mockResolvedValueOnce({ data: { badgeCount: 1 } })
            .mockResolvedValueOnce({ data: { accepted: true, duplicate: false, deviceCount: 1 } })

        client.sendToAllDevices('Permission Request', 'Claude wants to Bash', {
            sessionId: 'muted-session-1',
            requestId: 'req-2',
            tool: 'Bash',
            type: 'permission_request',
        })
        await vi.advanceTimersByTimeAsync(0)

        expect(mockPost).toHaveBeenCalledTimes(2)
        client.unregisterSessionMuteChecker('muted-session-1')
    })

    it('bypasses session mute when bypassMute is enabled', async () => {
        send.mockRestore()
        client.registerSessionMuteChecker('muted-session-2', () => true)

        mockGet.mockResolvedValue({
            data: {
                tokens: [
                    { id: '1', token: 'native-token', provider: 'doopush', createdAt: 1, updatedAt: 1 },
                ],
            },
        })
        mockPost
            .mockResolvedValueOnce({ data: { badgeCount: 2 } })
            .mockResolvedValueOnce({ data: { accepted: true, duplicate: false, deviceCount: 1 } })

        const result = await client.sendToAllDevicesAsync(
            'Urgent Alert',
            'Production migration failed',
            {
                type: 'inbox_notice',
                noticeId: 'notice-42',
                sessionId: 'muted-session-2',
                bypassMute: true,
            },
            { bypassMute: true },
        )

        expect(result).toEqual({
            attempted: true,
            suppressed: false,
            expoCount: 0,
            dooPushDeviceCount: 1,
            dooPushAccepted: true,
        })
        expect(mockPost).toHaveBeenCalledTimes(2)
        client.unregisterSessionMuteChecker('muted-session-2')
    })

    it('suppresses only completion push when session completion suppressor triggers, leaving permission pushes intact', async () => {
        send.mockRestore()
        let suppressNextCompletion = true
        client.registerSessionCompletionPushSuppressor('self-dismiss-session', () => {
            if (!suppressNextCompletion) return false
            suppressNextCompletion = false
            return true
        })

        mockGet.mockResolvedValue({
            data: {
                tokens: [
                    { id: '1', token: 'native-token', provider: 'doopush', createdAt: 1, updatedAt: 1 },
                ],
            },
        })
        mockPost
            .mockResolvedValueOnce({ data: { badgeCount: 1 } })
            .mockResolvedValueOnce({ data: { accepted: true, duplicate: false, deviceCount: 1 } })

        // Permission push during the turn still goes through
        client.sendToAllDevices('Permission Request', 'Claude wants to Bash', {
            sessionId: 'self-dismiss-session',
            requestId: 'req-1',
            tool: 'Bash',
            type: 'permission_request',
        })
        await vi.advanceTimersByTimeAsync(0)
        expect(mockPost).toHaveBeenCalledTimes(2)

        // First completion push is suppressed (one-shot)
        mockGet.mockClear()
        mockPost.mockClear()
        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'self-dismiss-session' })
        await vi.advanceTimersByTimeAsync(0)
        expect(mockGet).not.toHaveBeenCalled()
        expect(mockPost).not.toHaveBeenCalled()

        // Subsequent completion push runs normally
        mockGet.mockResolvedValueOnce({ data: { ok: true, data: { activity: {} } } })
        mockGet.mockResolvedValueOnce({
            data: {
                tokens: [
                    { id: '1', token: 'native-token', provider: 'doopush', createdAt: 1, updatedAt: 1 },
                ],
            },
        })
        mockPost
            .mockResolvedValueOnce({ data: { badgeCount: 1 } })
            .mockResolvedValueOnce({ data: { accepted: true, duplicate: false, deviceCount: 1 } })

        client.sendCompletionToAllDevices('Ready', 'Waiting', { sessionId: 'self-dismiss-session' })
        await vi.advanceTimersByTimeAsync(0)
        expect(mockPost).toHaveBeenCalledTimes(2)

        client.unregisterSessionCompletionPushSuppressor('self-dismiss-session')
    })

    it('includes message anchor fields in sendInboxNotice and updates anchor via PATCH', async () => {
        mockPost.mockResolvedValueOnce({
            data: { item: { id: 'notice-99', createdAt: 1700000001234 } },
        })
        mockPatch.mockResolvedValueOnce({
            data: { ok: true, meta: { messageId: 'msg-20', messageSeq: 20 } },
        })

        const sent = await client.sendInboxNotice({
            title: 'Article Ready',
            message: 'Draft #4 is ready for review.',
            sessionId: 'sess-9',
            sessionName: 'Writing',
            messageId: 'msg-18',
            messageSeq: 18,
            messageLocalId: 'local-18',
            push: false,
        })

        expect(sent).toEqual({
            noticeId: 'notice-99',
            sessionId: 'sess-9',
            messageId: 'msg-18',
            messageSeq: 18,
            messageLocalId: 'local-18',
            title: 'Article Ready',
            message: 'Draft #4 is ready for review.',
            urgency: 'normal',
            pushSent: false,
            createdAt: 1700000001234,
        })
        expect(mockPost).toHaveBeenCalledWith(
            'http://server/v1/feed/notice',
            expect.objectContaining({
                meta: expect.objectContaining({
                    sessionId: 'sess-9',
                    messageId: 'msg-18',
                    messageSeq: 18,
                    messageLocalId: 'local-18',
                }),
            }),
            expect.any(Object),
        )

        const updated = await client.updateInboxNoticeAnchor('notice-99', {
            messageId: 'msg-20',
            messageSeq: 20,
            messageLocalId: 'local-20',
        })
        expect(updated).toBe(true)
        expect(mockPatch).toHaveBeenCalledWith(
            'http://server/v1/feed/notice-99/anchor',
            {
                messageId: 'msg-20',
                messageSeq: 20,
                messageLocalId: 'local-20',
            },
            expect.objectContaining({
                headers: expect.objectContaining({ Authorization: 'Bearer token' }),
            }),
        )

        mockPatch.mockRejectedValueOnce(new Error('network error'))
        const failed = await client.updateInboxNoticeAnchor('notice-99', { messageSeq: 21 })
        expect(failed).toBe(false)
    })
})
