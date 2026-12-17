import { describe, expect, it, vi } from 'vitest'
import { normalizeWdaAxTree, WDA_FAST_SESSION_SETTINGS, WdaClient } from './wda-client'

interface RecordedRequest {
    method: string
    path: string
    body?: unknown
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    })
}

function createMockWdaFetch(
    handler?: (req: RecordedRequest) => Response | undefined
): {
    fetchFn: typeof fetch
    requests: RecordedRequest[]
    setWindowSize: (width: number, height: number) => void
} {
    const requests: RecordedRequest[] = []
    let windowSize = { width: 390, height: 844 }
    let sessionCounter = 0

    const fetchFn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
        const method = (init?.method ?? 'GET').toUpperCase()
        const path = `${url.pathname}${url.search}`
        const body =
            typeof init?.body === 'string' && init.body.length > 0
                ? JSON.parse(init.body)
                : undefined

        const recorded: RecordedRequest = { method, path, body }
        requests.push(recorded)

        const custom = handler?.(recorded)
        if (custom) {
            return custom
        }

        if (method === 'GET' && path === '/status') {
            return jsonResponse({
                value: { ready: true, state: 'success', os: { name: 'iOS', version: '18.3' } },
                sessionId: null,
            })
        }
        if (method === 'POST' && path === '/session') {
            sessionCounter += 1
            return jsonResponse({
                value: { sessionId: `SID-${sessionCounter}`, capabilities: {} },
                sessionId: `SID-${sessionCounter}`,
            })
        }
        if (method === 'DELETE' && path.startsWith('/session/')) {
            return jsonResponse({ value: null })
        }
        if (method === 'GET' && path.endsWith('/window/size')) {
            return jsonResponse({ value: windowSize })
        }
        if (method === 'GET' && path.endsWith('/wda/screen')) {
            return jsonResponse({ value: { scale: 3, statusBarSize: { width: 390, height: 47 } } })
        }
        if (method === 'POST' && path.endsWith('/appium/settings')) {
            return jsonResponse({ value: (body as { settings?: unknown })?.settings ?? {} })
        }
        if (method === 'GET' && path === '/screenshot') {
            const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
            return jsonResponse({ value: pngBytes.toString('base64') })
        }
        if (method === 'GET' && path.endsWith('/source?format=json&excluded_attributes=visible')) {
            return jsonResponse({
                value: {
                    type: 'XCUIElementTypeApplication',
                    name: 'Settings',
                    label: 'Settings',
                    rect: { x: 0, y: 0, width: 390, height: 844 },
                    isEnabled: '1',
                    children: [
                        {
                            type: 'XCUIElementTypeButton',
                            name: 'wifi_btn',
                            label: 'Wi-Fi',
                            value: 'On',
                            rect: { x: 19.5, y: 84.4, width: 351, height: 42.2 },
                            isEnabled: '1',
                            children: [],
                        },
                    ],
                },
            })
        }
        if (method === 'POST' && path.endsWith('/wda/getPasteboard')) {
            return jsonResponse({
                value: Buffer.from('你好 Happy 🚀', 'utf8').toString('base64'),
            })
        }

        return jsonResponse({ value: null })
    }) as unknown as typeof fetch

    return {
        fetchFn,
        requests,
        setWindowSize: (width: number, height: number) => {
            windowSize = { width, height }
        },
    }
}

describe('WdaClient', () => {
    it('creates, caches, recovers expired sessions, and deletes sessions cleanly', async () => {
        let expiredOnce = false
        const { fetchFn, requests } = createMockWdaFetch((req) => {
            if (!expiredOnce && req.method === 'POST' && req.path === '/session/SID-1/url') {
                expiredOnce = true
                return jsonResponse(
                    {
                        value: {
                            error: 'invalid session id',
                            message: 'Session does not exist',
                        },
                    },
                    404
                )
            }
            return undefined
        })

        const client = new WdaClient('http://127.0.0.1:8100/', { fetchFn })
        const status = await client.getStatus()
        expect(status.ready).toBe(true)

        const sid1 = await client.ensureSession()
        expect(sid1).toBe('SID-1')
        expect(await client.ensureSession()).toBe('SID-1')

        // Triggers expired session -> auto recreates SID-2 and retries /url
        await client.openUrl('https://example.com')
        expect(client.getSessionId()).toBe('SID-2')
        expect(requests.filter((r) => r.path === '/session')).toHaveLength(2)
        expect(requests.some((r) => r.path === '/session/SID-2/url')).toBe(true)

        await client.deleteSession()
        expect(client.getSessionId()).toBeNull()
        expect(requests.at(-1)).toMatchObject({ method: 'DELETE', path: '/session/SID-2' })
    })

    it('applies low-latency quality presets with quiescence disabled', async () => {
        const { fetchFn, requests } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', { fetchFn })

        const smooth = await client.applyQualityPreset('smooth')
        expect(smooth).toEqual({
            mjpegServerFramerate: 30,
            mjpegScalingFactor: 30,
            mjpegServerScreenshotQuality: 30,
            waitForIdleTimeout: 0,
            shouldWaitForQuiescence: false,
            animationCoolOffTimeout: 0,
            defaultActiveApplication: 'com.apple.springboard',
        })

        const standard = await client.applyQualityPreset('standard')
        expect(standard).toEqual({
            mjpegServerFramerate: 30,
            mjpegScalingFactor: 45,
            mjpegServerScreenshotQuality: 45,
            waitForIdleTimeout: 0,
            shouldWaitForQuiescence: false,
            animationCoolOffTimeout: 0,
            defaultActiveApplication: 'com.apple.springboard',
        })

        const hd = await client.applyQualityPreset('hd')
        expect(hd).toEqual({
            mjpegServerFramerate: 30,
            mjpegScalingFactor: 65,
            mjpegServerScreenshotQuality: 65,
            waitForIdleTimeout: 0,
            shouldWaitForQuiescence: false,
            animationCoolOffTimeout: 0,
            defaultActiveApplication: 'com.apple.springboard',
        })

        const hd60 = await client.applyQualityPreset('hd60')
        expect(hd60).toEqual({
            mjpegServerFramerate: 60,
            mjpegScalingFactor: 45,
            mjpegServerScreenshotQuality: 50,
            waitForIdleTimeout: 0,
            shouldWaitForQuiescence: false,
            animationCoolOffTimeout: 0,
            defaultActiveApplication: 'com.apple.springboard',
        })

        const native = await client.applyQualityPreset('native')
        expect(native).toEqual({
            mjpegServerFramerate: 60,
            mjpegScalingFactor: 100,
            mjpegServerScreenshotQuality: 90,
            waitForIdleTimeout: 0,
            shouldWaitForQuiescence: false,
            animationCoolOffTimeout: 0,
            defaultActiveApplication: 'com.apple.springboard',
        })

        const settingsCalls = requests.filter((r) => r.path.endsWith('/appium/settings'))
        expect(settingsCalls).toHaveLength(5)
        expect(settingsCalls[3].body).toEqual({ settings: hd60 })
        expect(settingsCalls[4].body).toEqual({ settings: native })
    })

    it('caches window size & scale and converts normalized [0,1] coords to logical pt for tap/doubleTap/longPress/swipe/gesture', async () => {
        const { fetchFn, requests } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', { fetchFn })

        const scale = await client.getScreenScale()
        expect(scale).toBe(3)

        await client.tap(0.5, 0.25)
        await client.doubleTap(0.5, 0.5, 100)
        await client.longPress(0.2, 0.8, 700)
        await client.swipe(0.1, 0.9, 0.9, 0.1, 350)
        await client.gesture([
            { type: 'begin', x: 0.1, y: 0.1 },
            { type: 'move', x: 0.5, y: 0.2, delayMs: 25 },
            { type: 'end', x: 0.8, y: 0.9, delayMs: 30 },
        ])

        // Window size fetched only once despite 5 pointer actions
        expect(requests.filter((r) => r.path.endsWith('/window/size'))).toHaveLength(1)

        const actionBodies = requests
            .filter((r) => r.path.endsWith('/actions'))
            .map((r) => (r.body as { actions: Array<{ actions: Array<Record<string, unknown>> }> }).actions[0].actions)

        expect(actionBodies).toHaveLength(5)
        // tap(0.5, 0.25) on 390x844 -> (195, 211)
        expect(actionBodies[0][0]).toMatchObject({ type: 'pointerMove', x: 195, y: 211 })
        // doubleTap has two pointerDown/pointerUp pairs + 100ms pause
        expect(actionBodies[1].filter((a) => a.type === 'pointerDown')).toHaveLength(2)
        expect(actionBodies[1].some((a) => a.type === 'pause' && a.duration === 100)).toBe(true)
        // longPress pauses 700ms
        expect(actionBodies[2].some((a) => a.type === 'pause' && a.duration === 700)).toBe(true)
        // swipe moves from (39, 760) to (351, 84) with duration 350
        expect(actionBodies[3][0]).toMatchObject({ type: 'pointerMove', x: 39, y: 760 })
        expect(actionBodies[3][3]).toMatchObject({
            type: 'pointerMove',
            duration: 350,
            x: 351,
            y: 84,
        })
        // gesture preserves waypoints
        expect(actionBodies[4].filter((a) => a.type === 'pointerMove')).toHaveLength(3)
    })

    it('translates streaming touch(begin/move/end) without blocking begin/move into tap, longPress, swipe, or curved gesture', async () => {
        let clock = 1_000
        const { fetchFn, requests } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', {
            fetchFn,
            now: () => clock,
        })

        // 1. Short tap
        await client.touch({ type: 'begin', x: 0.5, y: 0.5 })
        expect(requests).toHaveLength(0) // zero network calls on begin!
        clock += 50
        await client.touch({ type: 'end', x: 0.505, y: 0.502 })
        let actionCalls = requests.filter((r) => r.path.endsWith('/actions'))
        expect(actionCalls).toHaveLength(1)
        expect(
            (actionCalls[0].body as { actions: Array<{ actions: Array<{ type: string; duration?: number }> }> })
                .actions[0].actions
        ).toEqual([
            { type: 'pointerMove', duration: 0, x: 197, y: 424 },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerUp', button: 0 },
        ])

        // 2. Long press (>= 450ms, tiny movement)
        clock += 100
        await client.touch({ type: 'begin', x: 0.3, y: 0.4 })
        clock += 650
        await client.touch({ type: 'move', x: 0.301, y: 0.402 })
        expect(requests.filter((r) => r.path.endsWith('/actions'))).toHaveLength(1) // zero calls on move
        await client.touch({ type: 'end', x: 0.302, y: 0.4 })
        actionCalls = requests.filter((r) => r.path.endsWith('/actions'))
        expect(actionCalls).toHaveLength(2)
        expect(
            (actionCalls[1].body as { actions: Array<{ actions: Array<{ type: string; duration?: number }> }> })
                .actions[0].actions
        ).toContainEqual({ type: 'pause', duration: 650 })

        // 3. Straight swipe
        clock += 100
        await client.touch({ type: 'begin', x: 0.2, y: 0.8 })
        clock += 100
        await client.touch({ type: 'move', x: 0.2, y: 0.5 })
        clock += 120
        await client.touch({ type: 'end', x: 0.2, y: 0.2 })
        actionCalls = requests.filter((r) => r.path.endsWith('/actions'))
        expect(actionCalls).toHaveLength(3)
        expect(
            (actionCalls[2].body as { actions: Array<{ actions: Array<Record<string, unknown>> }> })
                .actions[0].actions[3]
        ).toMatchObject({ type: 'pointerMove', duration: 220, x: 78, y: 169 })

        // 4. Curved gesture path (large perpendicular deviation)
        clock += 100
        await client.touch({ type: 'begin', x: 0.1, y: 0.5 })
        clock += 40
        await client.touch({ type: 'move', x: 0.5, y: 0.1 })
        clock += 40
        await client.touch({ type: 'move', x: 0.7, y: 0.2 })
        clock += 40
        await client.touch({ type: 'end', x: 0.9, y: 0.5 })
        actionCalls = requests.filter((r) => r.path.endsWith('/actions'))
        expect(actionCalls).toHaveLength(4)
        expect(
            (actionCalls[3].body as { actions: Array<{ actions: Array<{ type: string }> }> })
                .actions[0].actions.filter((a) => a.type === 'pointerMove')
        ).toHaveLength(4)
    })

    it('handles typeText (plain, submit, paste), pressKey with modifiers, hardware buttons, and rotate cache refresh', async () => {
        const { fetchFn, requests, setWindowSize } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', { fetchFn })

        await client.typeText('Hi👋', { submit: true })
        expect(requests.at(-1)).toMatchObject({
            method: 'POST',
            path: '/session/SID-1/wda/keys',
            body: { value: ['H', 'i', '👋', '\n'] },
        })

        await client.typeText('paste me', { paste: true, submit: true })
        const pasteboardReq = requests.find((r) => r.path.endsWith('/wda/setPasteboard'))
        expect(pasteboardReq?.body).toEqual({
            content: Buffer.from('paste me', 'utf8').toString('base64'),
            contentType: 'plaintext',
        })
        expect(requests.some((r) => r.path.endsWith('/actions'))).toBe(true)

        await client.pressKey('Enter')
        expect(requests.at(-1)?.body).toEqual({ value: ['\n'] })

        await client.pressKey('KeyC', { meta: true })
        const keyAction = requests.at(-1)?.body as {
            actions: Array<{ type: string; actions: Array<{ type: string; value: string }> }>
        }
        expect(keyAction.actions[0].type).toBe('key')
        expect(keyAction.actions[0].actions[0]).toEqual({ type: 'keyDown', value: '\uE03D' })
        expect(keyAction.actions[0].actions[1]).toEqual({ type: 'keyDown', value: 'c' })

        await client.button('home')
        expect(requests.at(-1)).toMatchObject({
            path: '/session/SID-1/wda/pressButton',
            body: { name: 'home' },
        })
        await expect(client.button('recents')).rejects.toThrow(/App Switcher.*not supported on physical iOS/i)
        await client.button('volume_up')
        expect(requests.at(-1)?.body).toEqual({ name: 'volumeUp' })
        await client.button('volume_down')
        expect(requests.at(-1)?.body).toEqual({ name: 'volumeDown' })
        await client.button('lock')
        expect(requests.at(-1)?.path).toBe('/session/SID-1/wda/lock')
        await client.button('siri')
        expect(requests.at(-1)?.path).toBe('/session/SID-1/wda/siri/activate')

        // Rotate refreshes cached window size
        expect(await client.getWindowSizePoints()).toEqual({ width: 390, height: 844 })
        setWindowSize(844, 390)
        await client.rotate('landscape_left')
        expect(client.getCachedWindowSizePoints()).toEqual({ width: 844, height: 390 })
    })

    it('fetches PNG screenshot, normalized AX tree, UTF-8 clipboard, and launches/terminates apps', async () => {
        const { fetchFn, requests } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', { fetchFn })

        const png = await client.screenshot()
        expect(png.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

        const ax = await client.getAccessibilityTree()
        expect(requests.some((r) => r.method === 'GET' && r.path === '/session/SID-1/source?format=json&excluded_attributes=visible')).toBe(true)
        expect(ax).toHaveLength(1)
        expect(ax[0]).toMatchObject({
            role: 'Application',
            type: 'XCUIElementTypeApplication',
            label: 'Settings',
            frame: { x: 0, y: 0, width: 1, height: 1 },
        })
        expect(ax[0].children[0]).toMatchObject({
            role: 'Button',
            type: 'XCUIElementTypeButton',
            label: 'Wi-Fi',
            value: 'On',
            enabled: true,
            id: 'wifi_btn',
            frame: { x: 0.05, y: 0.1, width: 0.9, height: 0.05 },
        })

        // Truncation check
        const truncated = normalizeWdaAxTree(
            {
                type: 'XCUIElementTypeApplication',
                rect: { x: 0, y: 0, width: 100, height: 100 },
                children: [
                    { type: 'XCUIElementTypeStaticText', label: 'A', rect: { x: 0, y: 0, width: 10, height: 10 } },
                    { type: 'XCUIElementTypeStaticText', label: 'B', rect: { x: 0, y: 0, width: 10, height: 10 } },
                ],
            },
            { maxNodes: 2 }
        )
        expect(truncated[0].children).toHaveLength(1)
        expect(truncated[0].truncated).toBe(true)

        await client.setClipboard('你好 Happy 🚀')
        expect(await client.getClipboard()).toBe('你好 Happy 🚀')

        await client.launchApp('com.apple.Preferences', { args: ['-test'] })
        expect(requests.at(-1)).toMatchObject({
            path: '/session/SID-1/wda/apps/launch',
            body: { bundleId: 'com.apple.Preferences', arguments: ['-test'] },
        })
        await client.terminateApp('com.apple.Preferences')
        expect(requests.at(-1)).toMatchObject({
            path: '/session/SID-1/wda/apps/terminate',
            body: { bundleId: 'com.apple.Preferences' },
        })
    })

    it('applies WDA_FAST_SESSION_SETTINGS when creating or reusing an existing WDA session', async () => {
        // 1. New session creation sends full WDA_FAST_SESSION_SETTINGS in alwaysMatch
        const created = createMockWdaFetch()
        const createClient = new WdaClient('http://127.0.0.1:8100', { fetchFn: created.fetchFn })
        expect(await createClient.ensureSession()).toBe('SID-1')
        const postSession = created.requests.find((r) => r.method === 'POST' && r.path === '/session')
        expect(postSession?.body).toEqual({
            capabilities: {
                alwaysMatch: { ...WDA_FAST_SESSION_SETTINGS },
            },
        })

        // 2. Reused session from GET /status immediately applies WDA_FAST_SESSION_SETTINGS via /appium/settings
        const reused = createMockWdaFetch((req) => {
            if (req.method === 'GET' && req.path === '/status') {
                return jsonResponse({
                    value: { ready: true, state: 'success' },
                    sessionId: 'EXISTING-SID',
                })
            }
            return undefined
        })
        const reuseClient = new WdaClient('http://127.0.0.1:8100', { fetchFn: reused.fetchFn })
        expect(await reuseClient.ensureSession()).toBe('EXISTING-SID')
        expect(reused.requests.some((r) => r.method === 'POST' && r.path === '/session')).toBe(false)
        expect(
            reused.requests.find(
                (r) => r.method === 'POST' && r.path === '/session/EXISTING-SID/appium/settings'
            )?.body
        ).toEqual({
            settings: { ...WDA_FAST_SESSION_SETTINGS },
        })
    })

    it('uses session /source endpoint with maxDepth override, fallback retry at depth 10, and restores depth 25', async () => {
        // 1. Custom maxDepth updates before request and restores to 25 in finally
        const customMock = createMockWdaFetch()
        const customClient = new WdaClient('http://127.0.0.1:8100', { fetchFn: customMock.fetchFn })
        const nodes = await customClient.getAccessibilityTree({ maxDepth: 15 })
        expect(nodes).toHaveLength(1)
        const customSettings = customMock.requests
            .filter((r) => r.method === 'POST' && r.path === '/session/SID-1/appium/settings')
            .map((r) => r.body)
        expect(customSettings).toEqual([
            { settings: { snapshotMaxDepth: 15 } },
            { settings: { snapshotMaxDepth: 25 } },
        ])
        expect(
            customMock.requests.some(
                (r) =>
                    r.method === 'GET' &&
                    r.path === '/session/SID-1/source?format=json&excluded_attributes=visible'
            )
        ).toBe(true)

        // 2. First /source failure retries with snapshotMaxDepth: 10 and restores 25 afterwards
        let sourceAttempts = 0
        const retryMock = createMockWdaFetch((req) => {
            if (
                req.method === 'GET' &&
                req.path === '/session/SID-1/source?format=json&excluded_attributes=visible'
            ) {
                sourceAttempts += 1
                if (sourceAttempts === 1) {
                    return jsonResponse(
                        { value: { error: 'timeout', message: 'snapshot timed out' } },
                        500
                    )
                }
            }
            return undefined
        })
        const retryClient = new WdaClient('http://127.0.0.1:8100', { fetchFn: retryMock.fetchFn })
        const retriedNodes = await retryClient.getAccessibilityTree()
        expect(sourceAttempts).toBe(2)
        expect(retriedNodes).toHaveLength(1)
        const retrySettings = retryMock.requests
            .filter((r) => r.method === 'POST' && r.path === '/session/SID-1/appium/settings')
            .map((r) => r.body)
        expect(retrySettings).toEqual([
            { settings: { snapshotMaxDepth: 10 } },
            { settings: { snapshotMaxDepth: 25 } },
        ])
    })

    it('caps workbench touch() straight swipe replay duration at 450ms while keeping explicit swipe() uncapped', async () => {
        let clock = 5_000
        const { fetchFn, requests } = createMockWdaFetch()
        const client = new WdaClient('http://127.0.0.1:8100', {
            fetchFn,
            now: () => clock,
        })

        // Slow 2200ms drag via streaming touch() -> capped at 450ms
        await client.touch({ type: 'begin', x: 0.2, y: 0.8 })
        clock += 1_100
        await client.touch({ type: 'move', x: 0.2, y: 0.5 })
        clock += 1_100
        await client.touch({ type: 'end', x: 0.2, y: 0.2 })

        // Explicit CLI swipe() with 1800ms -> stays 1800ms
        await client.swipe(0.2, 0.8, 0.2, 0.2, 1_800)

        const actionBodies = requests
            .filter((r) => r.path.endsWith('/actions'))
            .map(
                (r) =>
                    (r.body as { actions: Array<{ actions: Array<Record<string, unknown>> }> })
                        .actions[0].actions
            )
        expect(actionBodies).toHaveLength(2)
        expect(actionBodies[0][3]).toMatchObject({ type: 'pointerMove', duration: 450 })
        expect(actionBodies[1][3]).toMatchObject({ type: 'pointerMove', duration: 1_800 })
    })
})
