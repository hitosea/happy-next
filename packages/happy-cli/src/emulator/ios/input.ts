/**
 * Pure TypeScript touch, gesture, text, keyboard, hardware button, and rotation
 * input helpers for `serve-sim`.
 *
 * Intentionally omits Orca's native macOS `keyboard-layout-macos` C++/ObjC addon:
 * - Pure ASCII US-keyboard text is sent via `serve-sim type` (or WS HID key frames).
 * - Non-ASCII / Unicode / emoji text or explicit `paste: true` stages text via
 *   simulator clipboard (`simctl pbcopy` / `devicectl pasteboard`) and dispatches
 *   `Cmd+V` (`KeyV` + `meta`) over the `serve-sim` WebSocket control channel.
 */

import WebSocket from 'ws'
import { IosEmulatorError } from './errors'
import { setSimulatorClipboard, type SimctlContextOptions } from './simctl'
import type {
    IosHardwareButton,
    IosKeyModifiers,
    IosOrientation,
    IosSwipeOptions,
    IosTouchPoint,
} from './types'

export const SERVE_SIM_TOUCH_MESSAGE_TAG = 0x03
export const SERVE_SIM_KEYBOARD_MESSAGE_TAG = 0x06

const SHIFT_USAGE = 225
const ALT_USAGE = 226
const META_USAGE = 227
const DEFAULT_FRAME_INTERVAL_MS = 16
const WS_OPEN_TIMEOUT_MS = 5_000
const PERSISTENT_WS_IDLE_TIMEOUT_MS = 10_000

export type ServeSimTouchType = 'begin' | 'move' | 'end'

export interface ServeSimTouchFrame {
    type: ServeSimTouchType
    x: number
    y: number
    edge?: number
}

export type ServeSimKeyboardType = 'down' | 'up'

export interface ServeSimKeyboardFrame {
    type: ServeSimKeyboardType
    usage: number
}

export interface TimedServeSimFrame {
    frame: Uint8Array
    delayAfterMs?: number
}

type KeyUsage = {
    shift: boolean
    usage: number
}

const NAMED_KEY_USAGES: Record<string, number> = {
    Backspace: 42,
    Delete: 76,
    End: 77,
    Escape: 41,
    Home: 74,
    PageDown: 78,
    PageUp: 75,
    ArrowRight: 79,
    ArrowLeft: 80,
    ArrowDown: 81,
    ArrowUp: 82,
}

const ASCII_KEY_USAGES: Record<string, KeyUsage> = buildAsciiKeyUsages()
const PHYSICAL_KEY_USAGES: ReadonlyMap<string, number> = buildPhysicalKeyUsages()

function buildPhysicalKeyUsages(): Map<string, number> {
    const usages: Record<string, number> = {
        ...NAMED_KEY_USAGES,
        Enter: 40,
        Return: 40,
        Tab: 43,
        Space: 44,
        Minus: 45,
        Equal: 46,
        BracketLeft: 47,
        BracketRight: 48,
        Backslash: 49,
        Semicolon: 51,
        Quote: 52,
        Backquote: 53,
        Comma: 54,
        Period: 55,
        Slash: 56,
        NumpadDivide: 84,
        NumpadMultiply: 85,
        NumpadSubtract: 86,
        NumpadAdd: 87,
        NumpadEnter: 88,
        Numpad0: 98,
        NumpadDecimal: 99,
        IntlBackslash: 100,
        NumpadEqual: 103,
        IntlRo: 135,
        IntlYen: 137,
    }
    for (let index = 0; index < 26; index += 1) {
        usages[`Key${String.fromCharCode(65 + index)}`] = 4 + index
    }
    for (let digit = 1; digit <= 9; digit += 1) {
        usages[`Digit${digit}`] = 29 + digit
        usages[`Numpad${digit}`] = 88 + digit
    }
    usages.Digit0 = 39
    return new Map(Object.entries(usages))
}

function buildAsciiKeyUsages(): Record<string, KeyUsage> {
    const usages: Record<string, KeyUsage> = {}
    for (let index = 0; index < 26; index += 1) {
        const usage = 4 + index
        usages[String.fromCharCode(97 + index)] = { usage, shift: false }
        usages[String.fromCharCode(65 + index)] = { usage, shift: true }
    }

    const digits = '1234567890'
    const shiftedDigits = '!@#$%^&*()'
    for (let index = 0; index < digits.length; index += 1) {
        const usage = 30 + index
        usages[digits[index]] = { usage, shift: false }
        usages[shiftedDigits[index]] = { usage, shift: true }
    }

    const punctuation: [string, string, number][] = [
        ['-', '_', 45],
        ['=', '+', 46],
        ['[', '{', 47],
        [']', '}', 48],
        ['\\', '|', 49],
        [';', ':', 51],
        ["'", '"', 52],
        ['`', '~', 53],
        [',', '<', 54],
        ['.', '>', 55],
        ['/', '?', 56],
    ]
    for (const [plain, shifted, usage] of punctuation) {
        usages[plain] = { usage, shift: false }
        usages[shifted] = { usage, shift: true }
    }

    usages[' '] = { usage: 44, shift: false }
    usages['\n'] = { usage: 40, shift: false }
    usages['\t'] = { usage: 43, shift: false }
    return usages
}

function buildUsageFrames(usage: number): ServeSimKeyboardFrame[] {
    return [
        { type: 'down', usage },
        { type: 'up', usage },
    ]
}

function buildKeyUsageFrames(
    key: KeyUsage,
    modifiers: IosKeyModifiers = {}
): ServeSimKeyboardFrame[] {
    let frames = buildUsageFrames(key.usage)
    const held = [
        modifiers.meta ? META_USAGE : 0,
        modifiers.alt ? ALT_USAGE : 0,
        key.shift || modifiers.shift ? SHIFT_USAGE : 0,
    ]
    for (const usage of held) {
        if (usage) {
            frames = [{ type: 'down', usage }, ...frames, { type: 'up', usage }]
        }
    }
    return frames
}

export function buildServeSimKeyboardFramesForCode(
    code: string,
    modifiers: IosKeyModifiers = {}
): ServeSimKeyboardFrame[] | null {
    const usage = PHYSICAL_KEY_USAGES.get(code)
    return usage === undefined ? null : buildKeyUsageFrames({ shift: false, usage }, modifiers)
}

export function buildServeSimKeyboardFramesForKey(
    key: string,
    modifiers: IosKeyModifiers = {}
): ServeSimKeyboardFrame[] | null {
    const textKey = key === 'Enter' || key === 'Return' ? '\n' : key === 'Tab' ? '\t' : key
    const asciiUsage = ASCII_KEY_USAGES[textKey]
    if (asciiUsage) {
        return buildKeyUsageFrames(asciiUsage, modifiers)
    }
    const namedUsage = NAMED_KEY_USAGES[key]
    if (namedUsage !== undefined) {
        return buildKeyUsageFrames({ shift: false, usage: namedUsage }, modifiers)
    }
    return buildServeSimKeyboardFramesForCode(key, modifiers)
}

export function isUSKeyboardText(text: string): boolean {
    for (const char of text) {
        if (char !== '\r' && !Object.prototype.hasOwnProperty.call(ASCII_KEY_USAGES, char)) {
            return false
        }
    }
    return true
}

export function encodeServeSimTouchFrame(touch: ServeSimTouchFrame): Uint8Array {
    const payload: ServeSimTouchFrame = {
        type: touch.type,
        x: touch.x,
        y: touch.y,
        ...(touch.edge !== undefined ? { edge: touch.edge } : {}),
    }
    const json = new TextEncoder().encode(JSON.stringify(payload))
    const frame = new Uint8Array(1 + json.length)
    frame[0] = SERVE_SIM_TOUCH_MESSAGE_TAG
    frame.set(json, 1)
    return frame
}

export function encodeServeSimKeyboardFrame(key: ServeSimKeyboardFrame): Uint8Array {
    const json = new TextEncoder().encode(JSON.stringify(key))
    const frame = new Uint8Array(1 + json.length)
    frame[0] = SERVE_SIM_KEYBOARD_MESSAGE_TAG
    frame.set(json, 1)
    return frame
}

export type EmulatorTextInputPlan =
    | { kind: 'keys' }
    | { kind: 'paste'; text: string; enterCount: number }

/**
 * Pure TypeScript text input planner (no native macOS keyboard layout addon).
 * - Explicit `paste: true` always pastes verbatim (preserving trailing newlines).
 * - Pure US ASCII text uses direct key typing when `usKeys` is enabled (default `true`).
 * - Any non-ASCII / Unicode / emoji text stages on the guest pasteboard and dispatches
 *   `Cmd+V` followed by any trailing Enter presses.
 */
export function planEmulatorTextInput(
    text: string,
    options: { paste?: boolean; usKeys?: boolean } = {}
): EmulatorTextInputPlan {
    if (options.paste) {
        return { kind: 'paste', text: text.replaceAll('\r', ''), enterCount: 0 }
    }
    if (options.usKeys !== false && isUSKeyboardText(text)) {
        return { kind: 'keys' }
    }
    const body = text.replace(/[\r\n]+$/, '')
    const enterCount = (text.slice(body.length).match(/\n/g) ?? []).length
    return { kind: 'paste', text: body.replaceAll('\r', ''), enterCount }
}

function clampUnit(value: number): number {
    if (!Number.isFinite(value)) {
        return 0
    }
    return Math.min(1, Math.max(0, value))
}

export function buildTapFrames(x: number, y: number): TimedServeSimFrame[] {
    const nx = clampUnit(x)
    const ny = clampUnit(y)
    return [
        { frame: encodeServeSimTouchFrame({ type: 'begin', x: nx, y: ny }), delayAfterMs: 25 },
        { frame: encodeServeSimTouchFrame({ type: 'end', x: nx, y: ny }), delayAfterMs: 16 },
    ]
}

export function buildDoubleTapFrames(
    x: number,
    y: number,
    intervalMs = 80
): TimedServeSimFrame[] {
    const nx = clampUnit(x)
    const ny = clampUnit(y)
    const gap = Math.max(20, intervalMs)
    return [
        { frame: encodeServeSimTouchFrame({ type: 'begin', x: nx, y: ny }), delayAfterMs: 25 },
        { frame: encodeServeSimTouchFrame({ type: 'end', x: nx, y: ny }), delayAfterMs: gap },
        { frame: encodeServeSimTouchFrame({ type: 'begin', x: nx, y: ny }), delayAfterMs: 25 },
        { frame: encodeServeSimTouchFrame({ type: 'end', x: nx, y: ny }), delayAfterMs: 16 },
    ]
}

export function buildLongPressFrames(
    x: number,
    y: number,
    durationMs = 600
): TimedServeSimFrame[] {
    const nx = clampUnit(x)
    const ny = clampUnit(y)
    const hold = Math.max(100, durationMs)
    return [
        { frame: encodeServeSimTouchFrame({ type: 'begin', x: nx, y: ny }), delayAfterMs: hold },
        { frame: encodeServeSimTouchFrame({ type: 'end', x: nx, y: ny }), delayAfterMs: 16 },
    ]
}

export function buildSwipeFrames(options: Omit<IosSwipeOptions, 'wsUrl'>): TimedServeSimFrame[] {
    const fromX = clampUnit(options.fromX)
    const fromY = clampUnit(options.fromY)
    const toX = clampUnit(options.toX)
    const toY = clampUnit(options.toY)
    const durationMs = Math.max(50, options.durationMs ?? 300)
    const steps = Math.max(2, options.steps ?? Math.max(5, Math.round(durationMs / 16)))
    const stepDelay = Math.max(8, Math.round(durationMs / steps))

    const frames: TimedServeSimFrame[] = [
        {
            frame: encodeServeSimTouchFrame({ type: 'begin', x: fromX, y: fromY }),
            delayAfterMs: stepDelay,
        },
    ]

    for (let step = 1; step < steps; step += 1) {
        const t = step / steps
        frames.push({
            frame: encodeServeSimTouchFrame({
                type: 'move',
                x: fromX + (toX - fromX) * t,
                y: fromY + (toY - fromY) * t,
            }),
            delayAfterMs: stepDelay,
        })
    }

    frames.push({
        frame: encodeServeSimTouchFrame({ type: 'end', x: toX, y: toY }),
        delayAfterMs: 16,
    })

    return frames
}

export function buildGestureFrames(points: readonly IosTouchPoint[]): TimedServeSimFrame[] {
    return points.map((point) => ({
        frame: encodeServeSimTouchFrame({
            type: point.type,
            x: clampUnit(point.x),
            y: clampUnit(point.y),
            ...(point.edge !== undefined ? { edge: point.edge } : {}),
        }),
        delayAfterMs: point.delayMs ?? DEFAULT_FRAME_INTERVAL_MS,
    }))
}

export type ServeSimFrameSender = (
    wsUrl: string,
    frames: readonly (Uint8Array | TimedServeSimFrame)[]
) => Promise<void>

/**
 * Keeps a single `serve-sim` WebSocket open across rapid streaming touch/key events
 * (`down -> move* -> up`) so 60Hz live input does not incur a handshake per frame.
 */
export class PersistentServeSimInputSocket {
    private ws: WebSocket | null = null
    private connecting: Promise<WebSocket> | null = null
    private idleTimer: NodeJS.Timeout | null = null
    private closed = false

    constructor(
        private readonly wsUrl: string,
        private readonly idleTimeoutMs = PERSISTENT_WS_IDLE_TIMEOUT_MS
    ) {}

    async send(frame: Uint8Array): Promise<void> {
        if (this.closed) {
            return
        }
        const socket = await this.ensureOpen()
        if (this.closed || socket.readyState !== WebSocket.OPEN) {
            return
        }
        socket.send(frame)
        this.bumpIdleTimer()
    }

    close(): void {
        this.closed = true
        this.clearIdleTimer()
        const current = this.ws
        this.ws = null
        this.connecting = null
        if (current) {
            try {
                current.close()
            } catch {
                current.terminate()
            }
        }
    }

    private ensureOpen(): Promise<WebSocket> {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            return Promise.resolve(this.ws)
        }
        if (this.connecting) {
            return this.connecting
        }
        const connectPromise = new Promise<WebSocket>((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl, {
                perMessageDeflate: false,
                handshakeTimeout: WS_OPEN_TIMEOUT_MS,
            })
            let settled = false
            const openTimer = setTimeout(() => {
                if (settled) {
                    return
                }
                settled = true
                ws.terminate()
                reject(
                    new IosEmulatorError(
                        'emulator_helper_failed',
                        'Emulator input stream did not open in time'
                    )
                )
            }, WS_OPEN_TIMEOUT_MS)

            ws.on('open', () => {
                if (settled) {
                    ws.close()
                    return
                }
                settled = true
                clearTimeout(openTimer)
                this.ws = ws
                this.bumpIdleTimer()
                resolve(ws)
            })
            ws.on('error', (error) => {
                if (!settled) {
                    settled = true
                    clearTimeout(openTimer)
                    reject(
                        error instanceof IosEmulatorError
                            ? error
                            : new IosEmulatorError('emulator_helper_failed', error.message, {
                                  cause: error,
                              })
                    )
                }
                if (this.ws === ws) {
                    this.ws = null
                }
            })
            ws.on('close', () => {
                clearTimeout(openTimer)
                if (this.ws === ws) {
                    this.ws = null
                    this.clearIdleTimer()
                }
            })
        }).finally(() => {
            if (this.connecting === connectPromise) {
                this.connecting = null
            }
        })

        this.connecting = connectPromise
        return connectPromise
    }

    private bumpIdleTimer(): void {
        this.clearIdleTimer()
        if (this.idleTimeoutMs <= 0) {
            return
        }
        this.idleTimer = setTimeout(() => {
            this.idleTimer = null
            const current = this.ws
            this.ws = null
            if (current) {
                try {
                    current.close()
                } catch {
                    current.terminate()
                }
            }
        }, this.idleTimeoutMs)
        this.idleTimer.unref?.()
    }

    private clearIdleTimer(): void {
        if (this.idleTimer) {
            clearTimeout(this.idleTimer)
            this.idleTimer = null
        }
    }
}

/**
 * Sends a timed sequence of binary touch/keyboard frames over a single `serve-sim`
 * WebSocket connection and closes cleanly once flushed.
 */
export const sendServeSimFrameSequence: ServeSimFrameSender = async (
    wsUrl: string,
    frames: readonly (Uint8Array | TimedServeSimFrame)[]
): Promise<void> => {
    if (frames.length === 0) {
        return
    }
    const normalized: TimedServeSimFrame[] = frames.map((item) =>
        item instanceof Uint8Array
            ? { frame: item, delayAfterMs: DEFAULT_FRAME_INTERVAL_MS }
            : item
    )

    await new Promise<void>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
            perMessageDeflate: false,
            handshakeTimeout: WS_OPEN_TIMEOUT_MS,
        })
        let index = 0
        let settled = false
        let timer: NodeJS.Timeout | null = null

        const cleanup = (): void => {
            clearTimeout(openTimer)
            if (timer) {
                clearTimeout(timer)
                timer = null
            }
        }

        const finish = (): void => {
            if (settled) {
                return
            }
            settled = true
            cleanup()
            resolve()
            ws.close()
        }

        const fail = (error: Error): void => {
            if (settled) {
                return
            }
            settled = true
            cleanup()
            reject(
                error instanceof IosEmulatorError
                    ? error
                    : new IosEmulatorError('emulator_helper_failed', error.message, { cause: error })
            )
            ws.terminate()
        }

        const openTimer = setTimeout(() => {
            fail(new Error('Emulator input stream did not open in time'))
        }, WS_OPEN_TIMEOUT_MS)

        const sendNext = (): void => {
            if (settled) {
                return
            }
            if (index >= normalized.length) {
                timer = setTimeout(finish, 50)
                return
            }
            const current = normalized[index++]
            ws.send(current.frame)
            timer = setTimeout(sendNext, current.delayAfterMs ?? DEFAULT_FRAME_INTERVAL_MS)
        }

        ws.on('open', () => {
            clearTimeout(openTimer)
            sendNext()
        })
        ws.on('error', (error) => {
            fail(error)
        })
        ws.on('close', () => {
            if (!settled) {
                fail(new Error('Emulator input stream closed before sequence completion'))
            }
        })
    })
}

const HARDWARE_BUTTON_MAP: Readonly<Record<string, string>> = {
    home: 'home',
    recents: 'app_switcher',
    recent: 'app_switcher',
    app_switch: 'app_switcher',
    app_switcher: 'app_switcher',
    'app-switcher': 'app_switcher',
    overview: 'app_switcher',
    lock: 'lock',
    power: 'lock',
    side_button: 'side-button',
    'side-button': 'side-button',
    volume_up: 'volume-up',
    'volume-up': 'volume-up',
    volup: 'volume-up',
    volume_down: 'volume-down',
    'volume-down': 'volume-down',
    voldown: 'volume-down',
    siri: 'siri',
    apple_pay: 'apple-pay',
    'apple-pay': 'apple-pay',
}

export function normalizeIosHardwareButton(button: IosHardwareButton | string): string {
    const key = button.trim().toLowerCase()
    const mapped = HARDWARE_BUTTON_MAP[key]
    if (!mapped) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Unsupported iOS hardware button "${button}". Supported: home, recents, app_switcher, lock, volume_up, volume_down, siri, side_button.`
        )
    }
    return mapped
}

const ORIENTATION_MAP: Readonly<Record<string, string>> = {
    portrait: 'portrait',
    landscape_left: 'landscape-left',
    'landscape-left': 'landscape-left',
    landscape: 'landscape-left',
    left: 'landscape-left',
    landscape_right: 'landscape-right',
    'landscape-right': 'landscape-right',
    right: 'landscape-right',
    portrait_upside_down: 'portrait-upside-down',
    'portrait-upside-down': 'portrait-upside-down',
    upside_down: 'portrait-upside-down',
    'upside-down': 'portrait-upside-down',
}

export function normalizeIosOrientation(orientation: IosOrientation | string): string {
    const key = orientation.trim().toLowerCase()
    const mapped = ORIENTATION_MAP[key]
    if (!mapped) {
        throw new IosEmulatorError(
            'emulator_invalid_argument',
            `Unsupported iOS orientation "${orientation}". Supported: portrait, landscape_left, landscape_right, portrait_upside_down.`
        )
    }
    return mapped
}

// Per-device serialization ensures concurrent paste operations never overwrite the guest pasteboard mid-Cmd+V.
const pendingTextOpsByDevice = new Map<string, Promise<void>>()

async function runSerializedByDevice<T>(udid: string, operation: () => Promise<T>): Promise<T> {
    const previous = pendingTextOpsByDevice.get(udid) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
        release = resolve
    })
    const tail = previous.then(() => current)
    pendingTextOpsByDevice.set(udid, tail)
    await previous
    try {
        return await operation()
    } finally {
        release()
        if (pendingTextOpsByDevice.get(udid) === tail) {
            pendingTextOpsByDevice.delete(udid)
        }
    }
}

export interface TypeSimulatorTextParams {
    udid: string
    text: string
    paste?: boolean
    wsUrl: string | null
    typeKeys: () => Promise<unknown>
    sendFrames?: ServeSimFrameSender
    simctlOptions?: SimctlContextOptions
}

export function typeSimulatorText(params: TypeSimulatorTextParams): Promise<void> {
    return runSerializedByDevice(params.udid, async () => {
        const plan = planEmulatorTextInput(params.text, {
            paste: params.paste ?? false,
            usKeys: true,
        })
        if (plan.kind === 'keys') {
            await params.typeKeys()
            return
        }
        if (!params.wsUrl) {
            throw new IosEmulatorError(
                'emulator_no_active',
                'No active iOS emulator WebSocket stream for clipboard paste input.'
            )
        }
        const frames: ServeSimKeyboardFrame[] = []
        if (plan.text) {
            await setSimulatorClipboard(params.udid, plan.text, params.simctlOptions)
            frames.push(...(buildServeSimKeyboardFramesForCode('KeyV', { meta: true }) ?? []))
        }
        for (let index = 0; index < plan.enterCount; index += 1) {
            frames.push(...(buildServeSimKeyboardFramesForCode('Enter') ?? []))
        }
        if (frames.length > 0) {
            const sender = params.sendFrames ?? sendServeSimFrameSequence
            await sender(params.wsUrl, frames.map(encodeServeSimKeyboardFrame))
        }
    })
}
