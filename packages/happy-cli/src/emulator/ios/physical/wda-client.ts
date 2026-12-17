/**
 * Pure `fetch` WebDriverAgent (WDA) REST client for macOS iOS physical devices.
 *
 * Features:
 * - Zero external runtime dependencies (Node.js built-in `fetch` with injectable `fetchFn`)
 * - Request timeout enforcement and automatic session creation / reuse / invalid-session recovery
 * - Low-latency MJPEG & quiescence settings presets
 * - Screen size & scale caching with `[0, 1]` normalized -> iOS logical point (pt) conversion
 * - Full W3C pointer & keyboard actions, streaming canvas `touch()` translation,
 *   hardware buttons, rotation, PNG screenshots, normalized accessibility tree,
 *   clipboard, URL deep links, and app launch/terminate
 */

import { IosEmulatorError } from '../errors'
import {
    DEFAULT_IOS_STREAM_QUALITY,
    isIosStreamQualityPreset,
    type IosAppLaunchOptions,
    type IosHardwareButton,
    type IosKeyModifiers,
    type IosOrientation,
    type IosStreamQualityPreset,
    type IosTouchPoint,
    type NormalizedAxFrame,
    type NormalizedAxNode,
} from '../types'
import {
    getWdaQualitySettings,
    type IosPhysicalScreenSize,
    type IosPhysicalTypeTextOptions,
    type WdaQualitySettings,
} from './types'

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000
const DEFAULT_MAX_AX_NODES = 500
const FALLBACK_SNAPSHOT_MAX_DEPTH = 10
const TOUCH_TAP_MAX_DISTANCE = 0.02
const TOUCH_LONG_PRESS_THRESHOLD_MS = 450
const TOUCH_CURVE_DEVIATION_THRESHOLD = 0.03
const MAX_BUFFERED_TOUCH_POINTS = 64

export const WDA_FAST_SESSION_SETTINGS = {
    shouldWaitForQuiescence: false,
    waitForIdleTimeout: 0,
    eventloopIdleDelaySec: 0,
    disableAutomaticScreenshots: true,
    defaultActiveApplication: 'com.apple.springboard',
    animationCoolOffTimeout: 0,
    snapshotMaxDepth: 25,
    customSnapshotTimeout: 5,
    shouldUseCompactResponses: true,
} as const

// W3C WebDriver special key code points
const W3C_KEYS = {
    Backspace: '\uE003',
    Tab: '\uE004',
    Return: '\uE006',
    Enter: '\uE007',
    Shift: '\uE008',
    Control: '\uE009',
    Alt: '\uE00A',
    Escape: '\uE00C',
    Space: '\uE00D',
    PageUp: '\uE00E',
    PageDown: '\uE00F',
    End: '\uE010',
    Home: '\uE011',
    ArrowLeft: '\uE012',
    ArrowUp: '\uE013',
    ArrowRight: '\uE014',
    ArrowDown: '\uE015',
    Delete: '\uE017',
    Meta: '\uE03D',
} as const

// WDA `/wda/keys` prefers standard control characters for common editing keys
const WDA_DIRECT_KEY_MAP: Readonly<Record<string, string>> = {
    enter: '\n',
    return: '\n',
    numpadenter: '\n',
    backspace: '\b',
    delete: '\uE017',
    tab: '\t',
    space: ' ',
    escape: W3C_KEYS.Escape,
    esc: W3C_KEYS.Escape,
    home: W3C_KEYS.Home,
    end: W3C_KEYS.End,
    pageup: W3C_KEYS.PageUp,
    pagedown: W3C_KEYS.PageDown,
    arrowleft: W3C_KEYS.ArrowLeft,
    arrowup: W3C_KEYS.ArrowUp,
    arrowright: W3C_KEYS.ArrowRight,
    arrowdown: W3C_KEYS.ArrowDown,
}

const W3C_ACTION_KEY_MAP: Readonly<Record<string, string>> = {
    enter: W3C_KEYS.Enter,
    return: W3C_KEYS.Return,
    numpadenter: W3C_KEYS.Enter,
    backspace: W3C_KEYS.Backspace,
    delete: W3C_KEYS.Delete,
    tab: W3C_KEYS.Tab,
    space: W3C_KEYS.Space,
    escape: W3C_KEYS.Escape,
    esc: W3C_KEYS.Escape,
    home: W3C_KEYS.Home,
    end: W3C_KEYS.End,
    pageup: W3C_KEYS.PageUp,
    pagedown: W3C_KEYS.PageDown,
    arrowleft: W3C_KEYS.ArrowLeft,
    arrowup: W3C_KEYS.ArrowUp,
    arrowright: W3C_KEYS.ArrowRight,
    arrowdown: W3C_KEYS.ArrowDown,
}

const WDA_ORIENTATION_MAP: Readonly<Record<string, string>> = {
    portrait: 'PORTRAIT',
    landscape_left: 'LANDSCAPE',
    'landscape-left': 'LANDSCAPE',
    landscape: 'LANDSCAPE',
    left: 'LANDSCAPE',
    landscape_right: 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT',
    'landscape-right': 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT',
    right: 'UIA_DEVICE_ORIENTATION_LANDSCAPERIGHT',
    portrait_upside_down: 'UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN',
    'portrait-upside-down': 'UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN',
    upside_down: 'UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN',
    'upside-down': 'UIA_DEVICE_ORIENTATION_PORTRAIT_UPSIDEDOWN',
}

export interface WdaClientOptions {
    fetchFn?: typeof fetch
    timeoutMs?: number
    now?: () => number
}

export interface WdaStatus {
    ready: boolean
    sessionId?: string
    state?: string
    message?: string
    os?: Record<string, unknown>
    ios?: Record<string, unknown>
    build?: Record<string, unknown>
}

interface ActiveTouchState {
    startPoint: IosTouchPoint
    startTime: number
    points: IosTouchPoint[]
}

interface WdaErrorInfo {
    isInvalidSession: boolean
    message: string
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        return value as Record<string, unknown>
    }
    return undefined
}

function asString(value: unknown): string {
    return typeof value === 'string' ? value : ''
}

function asFiniteNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function clamp01(value: number): number {
    if (!Number.isFinite(value)) {
        return 0
    }
    return Math.min(1, Math.max(0, value))
}

function round4(value: number): number {
    return Math.round(value * 10_000) / 10_000
}

function resolveKeyString(rawKey: string, forW3cAction: boolean): string {
    const trimmed = rawKey.trim()
    if (!trimmed) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            'Keyboard key must not be empty.'
        )
    }

    const lower = trimmed.toLowerCase()
    const table = forW3cAction ? W3C_ACTION_KEY_MAP : WDA_DIRECT_KEY_MAP
    if (Object.prototype.hasOwnProperty.call(table, lower)) {
        return table[lower]
    }

    const keyLetterMatch = /^Key([A-Z])$/.exec(trimmed)
    if (keyLetterMatch) {
        return keyLetterMatch[1].toLowerCase()
    }

    const digitMatch = /^(?:Digit|Numpad)([0-9])$/.exec(trimmed)
    if (digitMatch) {
        return digitMatch[1]
    }

    const codePoints = Array.from(trimmed)
    if (codePoints.length === 1) {
        return codePoints[0]
    }

    throw new IosEmulatorError(
        'emulator_invalid_argument',
        `Unsupported WDA keyboard key "${rawKey}".`
    )
}

function parseWdaError(statusCode: number, payload: unknown, rawBody: string): WdaErrorInfo {
    const record = asRecord(payload)
    const valueObj = asRecord(record?.value)
    const errorCode = asString(valueObj?.error).toLowerCase()
    const valueMessage = asString(valueObj?.message) || asString(record?.message)
    const legacyStatus = asFiniteNumber(record?.status)
    const combined = [errorCode, valueMessage, rawBody].filter(Boolean).join(' ')

    const isInvalidSession =
        errorCode === 'invalid session id' ||
        errorCode === 'no such session' ||
        legacyStatus === 6 ||
        /invalid session|no such session|session does not exist/i.test(combined)

    const detail = valueMessage || errorCode || rawBody.slice(0, 512) || `HTTP ${statusCode}`
    return {
        isInvalidSession,
        message: detail,
    }
}

function pointToSegmentDistance(
    px: number,
    py: number,
    ax: number,
    ay: number,
    bx: number,
    by: number
): number {
    const dx = bx - ax
    const dy = by - ay
    const lenSq = dx * dx + dy * dy
    if (lenSq <= 1e-12) {
        return Math.hypot(px - ax, py - ay)
    }
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq))
    const projX = ax + t * dx
    const projY = ay + t * dy
    return Math.hypot(px - projX, py - projY)
}

function readWdaRect(node: Record<string, unknown>): NormalizedAxFrame {
    const rect = asRecord(node.rect) ?? asRecord(node.frame)
    return {
        x: asFiniteNumber(rect?.x) ?? 0,
        y: asFiniteNumber(rect?.y) ?? 0,
        width: asFiniteNumber(rect?.width) ?? 0,
        height: asFiniteNumber(rect?.height) ?? 0,
    }
}

function normalizeWdaRole(typeStr: string, explicitRole: string): string {
    if (explicitRole) {
        return explicitRole
    }
    if (typeStr.startsWith('XCUIElementType')) {
        return typeStr.slice('XCUIElementType'.length)
    }
    return typeStr
}

function readWdaValueString(value: unknown): string {
    if (typeof value === 'string') {
        return value
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
        return String(value)
    }
    return ''
}

function readWdaEnabled(node: Record<string, unknown>): boolean {
    if (node.isEnabled === false || node.isEnabled === '0' || node.isEnabled === 0) {
        return false
    }
    if (node.enabled === false || node.enabled === '0' || node.enabled === 0) {
        return false
    }
    return true
}

function normalizeWdaNode(
    raw: unknown,
    screen: NormalizedAxFrame,
    budget: { remaining: number }
): NormalizedAxNode {
    budget.remaining -= 1
    const node = asRecord(raw) ?? {}
    const rawChildren = Array.isArray(node.children) ? node.children : []
    const children: NormalizedAxNode[] = []
    for (const child of rawChildren) {
        if (budget.remaining <= 0) {
            break
        }
        children.push(normalizeWdaNode(child, screen, budget))
    }

    const typeStr = asString(node.type)
    const rect = readWdaRect(node)
    const frame: NormalizedAxFrame = {
        x: round4((rect.x - screen.x) / screen.width),
        y: round4((rect.y - screen.y) / screen.height),
        width: round4(rect.width / screen.width),
        height: round4(rect.height / screen.height),
    }

    const normalized: NormalizedAxNode = {
        role: normalizeWdaRole(typeStr, asString(node.role)),
        type: typeStr,
        label: asString(node.label) || asString(node.name),
        value: readWdaValueString(node.value),
        enabled: readWdaEnabled(node),
        frame,
        children,
    }

    const id = asString(node.rawIdentifier) || asString(node.id) || asString(node.name)
    if (id) {
        normalized.id = id
    }
    if (children.length < rawChildren.length) {
        normalized.truncated = true
    }
    return normalized
}

/**
 * Normalizes a WDA `/source?format=json` accessibility tree into Happy's canonical
 * `NormalizedAxNode[]` format with `[0, 1]` screen-normalized frames.
 */
export function normalizeWdaAxTree(
    rawTree: unknown,
    options: { fallbackScreenSize?: IosPhysicalScreenSize; maxNodes?: number } = {}
): NormalizedAxNode[] {
    const roots = Array.isArray(rawTree) ? rawTree : asRecord(rawTree) ? [rawTree] : []
    if (roots.length === 0) {
        return []
    }

    const firstRect = readWdaRect(asRecord(roots[0]) ?? {})
    const screen: NormalizedAxFrame =
        firstRect.width > 0 && firstRect.height > 0
            ? firstRect
            : options.fallbackScreenSize &&
                options.fallbackScreenSize.width > 0 &&
                options.fallbackScreenSize.height > 0
              ? {
                    x: 0,
                    y: 0,
                    width: options.fallbackScreenSize.width,
                    height: options.fallbackScreenSize.height,
                }
              : { x: 0, y: 0, width: 1, height: 1 }

    const budget = { remaining: Math.max(1, options.maxNodes ?? DEFAULT_MAX_AX_NODES) }
    const normalized: NormalizedAxNode[] = []
    for (const root of roots) {
        if (budget.remaining <= 0) {
            break
        }
        normalized.push(normalizeWdaNode(root, screen, budget))
    }
    return normalized
}

export class WdaClient {
    readonly baseUrl: string
    private readonly fetchFn: typeof fetch
    private readonly timeoutMs: number
    private readonly now: () => number

    private sessionId: string | null = null
    private inFlightSession: Promise<string> | null = null
    private windowSizePoints: IosPhysicalScreenSize | null = null
    private screenScale: number | null = null
    private activeTouch: ActiveTouchState | null = null

    constructor(baseUrl: string, options: WdaClientOptions = {}) {
        const trimmed = baseUrl.trim().replace(/\/+$/, '')
        if (!trimmed) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                'WDA baseUrl must not be empty.'
            )
        }
        this.baseUrl = trimmed
        this.fetchFn = options.fetchFn ?? globalThis.fetch
        this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
        this.now = options.now ?? (() => Date.now())
    }

    getSessionId(): string | null {
        return this.sessionId
    }

    getCachedWindowSizePoints(): IosPhysicalScreenSize | null {
        return this.windowSizePoints
    }

    getCachedScreenScale(): number | null {
        return this.screenScale
    }

    private async requestJson(
        method: 'GET' | 'POST' | 'DELETE',
        path: string,
        body?: unknown,
        timeoutMs = this.timeoutMs
    ): Promise<{ status: number; payload: unknown; rawBody: string }> {
        const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`
        const controller = new AbortController()
        const timer =
            timeoutMs > 0
                ? setTimeout(() => {
                      controller.abort(new Error(`WDA request timed out after ${timeoutMs}ms`))
                  }, timeoutMs)
                : null

        try {
            const response = await this.fetchFn(url, {
                method,
                headers:
                    body !== undefined
                        ? {
                              'Content-Type': 'application/json',
                              Accept: 'application/json',
                          }
                        : { Accept: 'application/json' },
                ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                signal: controller.signal,
            })

            const rawBody = await response.text()
            let payload: unknown = null
            if (rawBody.trim().length > 0) {
                try {
                    payload = JSON.parse(rawBody)
                } catch {
                    payload = null
                }
            }
            return { status: response.status, payload, rawBody }
        } catch (error) {
            if (error instanceof IosEmulatorError) {
                throw error
            }
            const detail =
                error instanceof Error ? error.message : 'unknown WDA network error'
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `WDA request ${method} ${path} failed: ${detail}`,
                { cause: error }
            )
        } finally {
            if (timer) {
                clearTimeout(timer)
            }
        }
    }

    private assertResponseOk(
        method: string,
        path: string,
        res: { status: number; payload: unknown; rawBody: string }
    ): Record<string, unknown> {
        const record = asRecord(res.payload)
        const valueObj = asRecord(record?.value)
        const hasWdaError =
            res.status >= 400 ||
            typeof valueObj?.error === 'string' ||
            (typeof record?.status === 'number' && record.status !== 0)

        if (hasWdaError) {
            const err = parseWdaError(res.status, res.payload, res.rawBody)
            throw new IosEmulatorError(
                'emulator_helper_failed',
                `WDA ${method} ${path} failed (${res.status}): ${err.message}`
            )
        }
        return record ?? {}
    }

    private async sessionRequest(
        method: 'GET' | 'POST' | 'DELETE',
        sessionPath: string,
        body?: unknown,
        timeoutMs = this.timeoutMs
    ): Promise<Record<string, unknown>> {
        const normalizedPath = sessionPath.startsWith('/') ? sessionPath : `/${sessionPath}`
        let sid = await this.ensureSession()
        let res = await this.requestJson(method, `/session/${sid}${normalizedPath}`, body, timeoutMs)

        const errInfo = parseWdaError(res.status, res.payload, res.rawBody)
        const record = asRecord(res.payload)
        const valueObj = asRecord(record?.value)
        const isFailure =
            res.status >= 400 ||
            typeof valueObj?.error === 'string' ||
            (typeof record?.status === 'number' && record.status !== 0)

        if (isFailure && errInfo.isInvalidSession) {
            this.sessionId = null
            sid = await this.ensureSession({ forceNew: true })
            res = await this.requestJson(
                method,
                `/session/${sid}${normalizedPath}`,
                body,
                timeoutMs
            )
        }

        return this.assertResponseOk(method, `/session/${sid}${normalizedPath}`, res)
    }

    async getStatus(timeoutMs = this.timeoutMs): Promise<WdaStatus> {
        const res = await this.requestJson('GET', '/status', undefined, timeoutMs)
        const record = this.assertResponseOk('GET', '/status', res)
        const value = asRecord(record.value)
        const state = asString(value?.state) || asString(record.state) || undefined
        const sessionId =
            asString(record.sessionId) || asString(value?.sessionId) || undefined
        const ready =
            typeof value?.ready === 'boolean'
                ? value.ready
                : state === undefined || state.toLowerCase() === 'success'

        return {
            ready,
            ...(sessionId ? { sessionId } : {}),
            ...(state ? { state } : {}),
            ...(asString(value?.message) ? { message: asString(value?.message) } : {}),
            ...(asRecord(value?.os) ? { os: asRecord(value?.os) } : {}),
            ...(asRecord(value?.ios) ? { ios: asRecord(value?.ios) } : {}),
            ...(asRecord(value?.build) ? { build: asRecord(value?.build) } : {}),
        }
    }

    async ensureSession(options: { forceNew?: boolean } = {}): Promise<string> {
        if (!options.forceNew && this.sessionId) {
            return this.sessionId
        }
        if (this.inFlightSession && !options.forceNew) {
            return this.inFlightSession
        }

        const createPromise = (async (): Promise<string> => {
            if (!options.forceNew) {
                try {
                    const status = await this.getStatus()
                    if (status.sessionId) {
                        this.sessionId = status.sessionId
                        await this.requestJson(
                            'POST',
                            `/session/${status.sessionId}/appium/settings`,
                            { settings: { ...WDA_FAST_SESSION_SETTINGS } }
                        ).catch(() => undefined)
                        return status.sessionId
                    }
                } catch {
                    // Proceed to explicit POST /session below.
                }
            }

            const res = await this.requestJson('POST', '/session', {
                capabilities: {
                    alwaysMatch: {
                        ...WDA_FAST_SESSION_SETTINGS,
                    },
                },
            })
            const record = this.assertResponseOk('POST', '/session', res)
            const value = asRecord(record.value)
            const sid = asString(value?.sessionId) || asString(record.sessionId)
            if (!sid) {
                throw new IosEmulatorError(
                    'emulator_helper_failed',
                    'WDA POST /session succeeded without returning a sessionId.'
                )
            }
            this.sessionId = sid
            return sid
        })()

        this.inFlightSession = createPromise
        try {
            return await createPromise
        } finally {
            if (this.inFlightSession === createPromise) {
                this.inFlightSession = null
            }
        }
    }

    async deleteSession(): Promise<void> {
        const sid = this.sessionId
        this.sessionId = null
        this.windowSizePoints = null
        this.screenScale = null
        this.activeTouch = null
        if (!sid) {
            return
        }
        try {
            await this.requestJson('DELETE', `/session/${sid}`)
        } catch {
            // Best-effort cleanup when closing a session.
        }
    }

    async updateSettings(settings: Record<string, unknown>): Promise<Record<string, unknown>> {
        const res = await this.sessionRequest('POST', '/appium/settings', { settings })
        return asRecord(res.value) ?? settings
    }

    async applyQualityPreset(
        preset: IosStreamQualityPreset = DEFAULT_IOS_STREAM_QUALITY
    ): Promise<WdaQualitySettings> {
        if (!isIosStreamQualityPreset(preset)) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Invalid quality preset "${String(preset)}". Expected smooth, standard, hd, hd60, or native.`
            )
        }
        const settings = getWdaQualitySettings(preset)
        await this.updateSettings({ ...settings })
        return settings
    }

    async getWindowSizePoints(
        options: { refresh?: boolean } = {}
    ): Promise<IosPhysicalScreenSize> {
        if (!options.refresh && this.windowSizePoints) {
            return this.windowSizePoints
        }
        const res = await this.sessionRequest('GET', '/window/size')
        const value = asRecord(res.value)
        const width = asFiniteNumber(value?.width)
        const height = asFiniteNumber(value?.height)
        if (!width || !height || width <= 0 || height <= 0) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                'WDA /window/size returned invalid screen dimensions.'
            )
        }
        const size: IosPhysicalScreenSize = { width, height }
        this.windowSizePoints = size
        return size
    }

    async getScreenScale(options: { refresh?: boolean } = {}): Promise<number> {
        if (!options.refresh && this.screenScale !== null) {
            return this.screenScale
        }
        const res = await this.sessionRequest('GET', '/wda/screen')
        const value = asRecord(res.value)
        const scale = asFiniteNumber(value?.scale)
        const resolved = scale && scale > 0 ? scale : 2
        this.screenScale = resolved
        return resolved
    }

    private async toPoints(x: number, y: number): Promise<{ x: number; y: number }> {
        const size = await this.getWindowSizePoints()
        return {
            x: Math.round(clamp01(x) * size.width),
            y: Math.round(clamp01(y) * size.height),
        }
    }

    private async performTouchActions(actions: Record<string, unknown>[]): Promise<void> {
        await this.sessionRequest('POST', '/actions', {
            actions: [
                {
                    type: 'pointer',
                    id: 'finger1',
                    parameters: { pointerType: 'touch' },
                    actions,
                },
            ],
        })
    }

    async tap(x: number, y: number): Promise<void> {
        const pt = await this.toPoints(x, y)
        await this.performTouchActions([
            { type: 'pointerMove', duration: 0, x: pt.x, y: pt.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerUp', button: 0 },
        ])
    }

    async doubleTap(x: number, y: number, intervalMs = 80): Promise<void> {
        const pt = await this.toPoints(x, y)
        const gap = Math.max(20, Math.round(intervalMs))
        await this.performTouchActions([
            { type: 'pointerMove', duration: 0, x: pt.x, y: pt.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerUp', button: 0 },
            { type: 'pause', duration: gap },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerUp', button: 0 },
        ])
    }

    async longPress(x: number, y: number, durationMs = 600): Promise<void> {
        const pt = await this.toPoints(x, y)
        const hold = Math.max(50, Math.round(durationMs))
        await this.performTouchActions([
            { type: 'pointerMove', duration: 0, x: pt.x, y: pt.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: hold },
            { type: 'pointerUp', button: 0 },
        ])
    }

    async swipe(
        fromX: number,
        fromY: number,
        toX: number,
        toY: number,
        durationMs = 300
    ): Promise<void> {
        const from = await this.toPoints(fromX, fromY)
        const to = await this.toPoints(toX, toY)
        const moveDuration = Math.max(20, Math.round(durationMs))
        await this.performTouchActions([
            { type: 'pointerMove', duration: 0, x: from.x, y: from.y },
            { type: 'pointerDown', button: 0 },
            { type: 'pause', duration: 20 },
            { type: 'pointerMove', duration: moveDuration, x: to.x, y: to.y },
            { type: 'pointerUp', button: 0 },
        ])
    }

    async gesture(points: readonly IosTouchPoint[]): Promise<void> {
        if (points.length === 0) {
            return
        }
        const size = await this.getWindowSizePoints()
        const actions: Record<string, unknown>[] = []
        let pointerDown = false
        let lastX: number | null = null
        let lastY: number | null = null

        for (const point of points) {
            const x = Math.round(clamp01(point.x) * size.width)
            const y = Math.round(clamp01(point.y) * size.height)
            const stepDuration =
                point.delayMs !== undefined && point.delayMs >= 0
                    ? Math.round(point.delayMs)
                    : 16

            if (point.type === 'begin') {
                actions.push({ type: 'pointerMove', duration: 0, x, y })
                actions.push({ type: 'pointerDown', button: 0 })
                if (point.delayMs && point.delayMs > 0) {
                    actions.push({ type: 'pause', duration: Math.round(point.delayMs) })
                }
                pointerDown = true
            } else if (point.type === 'move') {
                if (!pointerDown) {
                    actions.push({ type: 'pointerMove', duration: 0, x, y })
                    actions.push({ type: 'pointerDown', button: 0 })
                    pointerDown = true
                } else {
                    actions.push({ type: 'pointerMove', duration: stepDuration, x, y })
                }
            } else if (point.type === 'end') {
                if (!pointerDown) {
                    actions.push({ type: 'pointerMove', duration: 0, x, y })
                    actions.push({ type: 'pointerDown', button: 0 })
                } else if (lastX !== x || lastY !== y) {
                    actions.push({ type: 'pointerMove', duration: stepDuration, x, y })
                } else if (point.delayMs && point.delayMs > 0) {
                    actions.push({ type: 'pause', duration: Math.round(point.delayMs) })
                }
                actions.push({ type: 'pointerUp', button: 0 })
                pointerDown = false
            }

            lastX = x
            lastY = y
        }

        if (pointerDown) {
            actions.push({ type: 'pointerUp', button: 0 })
        }

        await this.performTouchActions(actions)
    }

    /**
     * Handles live streaming canvas touch events (`begin` / `move` / `end`) without
     * blocking network I/O on `begin` or `move`. Translates the completed gesture on
     * `end` into WDA `tap`, `longPress`, `swipe`, or multi-point `gesture`.
     */
    async touch(point: IosTouchPoint): Promise<void> {
        const normalizedPoint: IosTouchPoint = {
            ...point,
            x: clamp01(point.x),
            y: clamp01(point.y),
        }

        if (normalizedPoint.type === 'begin') {
            this.activeTouch = {
                startPoint: normalizedPoint,
                startTime: this.now(),
                points: [normalizedPoint],
            }
            return
        }

        if (normalizedPoint.type === 'move') {
            if (!this.activeTouch) {
                return
            }
            if (this.activeTouch.points.length < MAX_BUFFERED_TOUCH_POINTS) {
                this.activeTouch.points.push(normalizedPoint)
            } else {
                this.activeTouch.points[this.activeTouch.points.length - 1] = normalizedPoint
            }
            return
        }

        // `end`
        const active = this.activeTouch
        this.activeTouch = null
        if (!active) {
            await this.tap(normalizedPoint.x, normalizedPoint.y)
            return
        }

        const start = active.startPoint
        const end = normalizedPoint
        const allPoints = [...active.points, end]

        let elapsedMs = Math.max(0, this.now() - active.startTime)
        if (elapsedMs === 0) {
            const delaySum = allPoints.reduce(
                (acc, item) => acc + (item.delayMs && item.delayMs > 0 ? item.delayMs : 0),
                0
            )
            elapsedMs = delaySum
        }

        let maxDistFromStart = 0
        for (const p of allPoints) {
            const dist = Math.hypot(p.x - start.x, p.y - start.y)
            if (dist > maxDistFromStart) {
                maxDistFromStart = dist
            }
        }

        if (maxDistFromStart < TOUCH_TAP_MAX_DISTANCE) {
            if (elapsedMs >= TOUCH_LONG_PRESS_THRESHOLD_MS) {
                await this.longPress(
                    start.x,
                    start.y,
                    Math.min(5_000, Math.max(TOUCH_LONG_PRESS_THRESHOLD_MS, elapsedMs))
                )
                return
            }
            await this.tap(end.x, end.y)
            return
        }

        const endDist = Math.hypot(end.x - start.x, end.y - start.y)
        let maxDeviation = 0
        for (let i = 1; i < allPoints.length - 1; i += 1) {
            const p = allPoints[i]
            const deviation = pointToSegmentDistance(
                p.x,
                p.y,
                start.x,
                start.y,
                end.x,
                end.y
            )
            if (deviation > maxDeviation) {
                maxDeviation = deviation
            }
        }

        const isCurvedPath =
            allPoints.length >= 4 &&
            (maxDeviation > TOUCH_CURVE_DEVIATION_THRESHOLD || endDist < TOUCH_TAP_MAX_DISTANCE)

        if (isCurvedPath) {
            await this.gesture(allPoints)
            return
        }

        const swipeDuration = Math.min(450, Math.max(80, elapsedMs || 200))
        await this.swipe(start.x, start.y, end.x, end.y, swipeDuration)
    }

    async typeText(text: string, options: IosPhysicalTypeTextOptions = {}): Promise<void> {
        if (options.paste) {
            if (text.length > 0) {
                await this.setClipboard(text)
                await this.pressKey('v', { meta: true })
            }
            if (options.submit) {
                await this.sessionRequest('POST', '/wda/keys', { value: ['\n'] })
            }
            return
        }

        const fullText = options.submit ? `${text}\n` : text
        if (fullText.length === 0) {
            return
        }
        await this.sessionRequest('POST', '/wda/keys', {
            value: Array.from(fullText),
        })
    }

    async pressKey(key: string, modifiers?: IosKeyModifiers): Promise<void> {
        const hasModifiers = Boolean(modifiers?.shift || modifiers?.alt || modifiers?.meta)
        if (!hasModifiers) {
            const mapped = resolveKeyString(key, false)
            await this.sessionRequest('POST', '/wda/keys', { value: [mapped] })
            return
        }

        const mapped = resolveKeyString(key, true)
        const activeMods: string[] = []
        if (modifiers?.meta) {
            activeMods.push(W3C_KEYS.Meta)
        }
        if (modifiers?.alt) {
            activeMods.push(W3C_KEYS.Alt)
        }
        if (modifiers?.shift) {
            activeMods.push(W3C_KEYS.Shift)
        }

        const keyActions: Record<string, unknown>[] = []
        for (const mod of activeMods) {
            keyActions.push({ type: 'keyDown', value: mod })
        }
        keyActions.push({ type: 'keyDown', value: mapped })
        keyActions.push({ type: 'keyUp', value: mapped })
        for (let i = activeMods.length - 1; i >= 0; i -= 1) {
            keyActions.push({ type: 'keyUp', value: activeMods[i] })
        }

        await this.sessionRequest('POST', '/actions', {
            actions: [
                {
                    type: 'key',
                    id: 'keyboard1',
                    actions: keyActions,
                },
            ],
        })
    }

    async button(button: IosHardwareButton | string): Promise<void> {
        const normalized = button.trim().toLowerCase()
        if (normalized === 'home') {
            await this.sessionRequest('POST', '/wda/pressButton', { name: 'home' })
            return
        }
        if (
            normalized === 'recents' ||
            normalized === 'recent' ||
            normalized === 'app_switch' ||
            normalized === 'app_switcher' ||
            normalized === 'app-switcher' ||
            normalized === 'overview'
        ) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                'Opening the App Switcher ("recents") is not supported on physical iOS devices due to Apple XCUITest restrictions. Use "app launch" to switch apps or "button home" to return to the Home Screen.'
            )
        }
        if (
            normalized === 'volume_up' ||
            normalized === 'volume-up' ||
            normalized === 'volup' ||
            normalized === 'volumeup'
        ) {
            await this.sessionRequest('POST', '/wda/pressButton', { name: 'volumeUp' })
            return
        }
        if (
            normalized === 'volume_down' ||
            normalized === 'volume-down' ||
            normalized === 'voldown' ||
            normalized === 'volumedown'
        ) {
            await this.sessionRequest('POST', '/wda/pressButton', { name: 'volumeDown' })
            return
        }
        if (
            normalized === 'lock' ||
            normalized === 'power' ||
            normalized === 'side_button' ||
            normalized === 'side-button'
        ) {
            await this.sessionRequest('POST', '/wda/lock', {})
            return
        }
        if (normalized === 'siri') {
            await this.sessionRequest('POST', '/wda/siri/activate', { text: '' })
            return
        }

        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Unsupported physical iOS hardware button "${button}". Supported: home, lock, power, side_button, volume_up, volume_down, siri.`
        )
    }

    async rotate(orientation: IosOrientation | string): Promise<void> {
        const key = orientation.trim().toLowerCase()
        const mapped = WDA_ORIENTATION_MAP[key]
        if (!mapped) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                `Unsupported iOS orientation "${orientation}". Supported: portrait, landscape_left, landscape_right, portrait_upside_down.`
            )
        }
        await this.sessionRequest('POST', '/orientation', { orientation: mapped })
        this.windowSizePoints = null
        await this.getWindowSizePoints({ refresh: true }).catch(() => undefined)
    }

    async screenshot(timeoutMs = this.timeoutMs): Promise<Buffer> {
        const res = await this.requestJson('GET', '/screenshot', undefined, timeoutMs)
        const record = this.assertResponseOk('GET', '/screenshot', res)
        const base64 = asString(record.value)
        if (!base64) {
            throw new IosEmulatorError(
                'emulator_helper_failed',
                'WDA /screenshot returned an empty image payload.'
            )
        }
        return Buffer.from(base64, 'base64')
    }

    async getAccessibilityTree(
        options: { maxNodes?: number; maxDepth?: number; timeoutMs?: number } = {}
    ): Promise<NormalizedAxNode[]> {
        const timeoutMs = options.timeoutMs ?? this.timeoutMs
        const sourcePath = '/source?format=json&excluded_attributes=visible'
        const requestedDepth =
            typeof options.maxDepth === 'number' &&
            Number.isFinite(options.maxDepth) &&
            options.maxDepth >= 1 &&
            options.maxDepth <= 50
                ? Math.floor(options.maxDepth)
                : undefined

        let depthModified = false
        let record: Record<string, unknown>

        try {
            if (
                requestedDepth !== undefined &&
                requestedDepth !== WDA_FAST_SESSION_SETTINGS.snapshotMaxDepth
            ) {
                await this.updateSettings({ snapshotMaxDepth: requestedDepth }).catch(
                    () => undefined
                )
                depthModified = true
            }

            try {
                record = await this.sessionRequest('GET', sourcePath, undefined, timeoutMs)
            } catch {
                await this.updateSettings({
                    snapshotMaxDepth: FALLBACK_SNAPSHOT_MAX_DEPTH,
                }).catch(() => undefined)
                depthModified = true
                record = await this.sessionRequest('GET', sourcePath, undefined, timeoutMs)
            }
        } finally {
            if (depthModified) {
                await this.updateSettings({
                    snapshotMaxDepth: WDA_FAST_SESSION_SETTINGS.snapshotMaxDepth,
                }).catch(() => undefined)
            }
        }

        let rawTree: unknown = record.value
        if (typeof rawTree === 'string') {
            try {
                rawTree = JSON.parse(rawTree)
            } catch (error) {
                throw new IosEmulatorError(
                    'emulator_error',
                    'WDA /source?format=json returned invalid JSON in value.',
                    { cause: error }
                )
            }
        }
        return normalizeWdaAxTree(rawTree, {
            fallbackScreenSize: this.windowSizePoints ?? undefined,
            maxNodes: options.maxNodes,
        })
    }

    async openUrl(url: string): Promise<void> {
        if (!url.trim()) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                'URL must not be empty.'
            )
        }
        await this.sessionRequest('POST', '/url', { url })
    }

    async setClipboard(text: string): Promise<void> {
        const content = Buffer.from(text, 'utf8').toString('base64')
        await this.sessionRequest('POST', '/wda/setPasteboard', {
            content,
            contentType: 'plaintext',
        })
    }

    async getClipboard(): Promise<string> {
        const res = await this.sessionRequest('POST', '/wda/getPasteboard', {
            contentType: 'plaintext',
        })
        const encoded = asString(res.value)
        if (!encoded) {
            return ''
        }
        return Buffer.from(encoded, 'base64').toString('utf8')
    }

    async launchApp(bundleId: string, options: IosAppLaunchOptions = {}): Promise<void> {
        if (!bundleId.trim()) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                'bundleId must not be empty.'
            )
        }
        await this.sessionRequest('POST', '/wda/apps/launch', {
            bundleId,
            ...(options.args && options.args.length > 0 ? { arguments: options.args } : {}),
            ...(options.env && Object.keys(options.env).length > 0
                ? { environment: options.env }
                : {}),
        })
    }

    async terminateApp(bundleId: string): Promise<void> {
        if (!bundleId.trim()) {
            throw new IosEmulatorError(
                'emulator_invalid_argument',
                'bundleId must not be empty.'
            )
        }
        await this.sessionRequest('POST', '/wda/apps/terminate', { bundleId })
    }
}
