import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
    buildDoubleTapFrames,
    buildLongPressFrames,
    buildServeSimKeyboardFramesForCode,
    buildServeSimKeyboardFramesForKey,
    buildSwipeFrames,
    buildTapFrames,
    encodeServeSimKeyboardFrame,
    encodeServeSimTouchFrame,
    isUSKeyboardText,
    normalizeIosHardwareButton,
    normalizeIosOrientation,
    planEmulatorTextInput,
    SERVE_SIM_KEYBOARD_MESSAGE_TAG,
    SERVE_SIM_TOUCH_MESSAGE_TAG,
} from './input'
import {
    deriveAxUrlFromStreamUrl,
    materializeServeSimRuntime,
    parseServeSimCommandArgs,
    parseServeSimDetachedSession,
    parseServeSimHelperProcesses,
    resolveServeSimExecutable,
    serveSimKillArgs,
    stripEmulatorTargetArgs,
} from './serve-sim-runtime'

function decodeTaggedFrame<T>(frame: Uint8Array, expectedTag: number): T {
    expect(frame[0]).toBe(expectedTag)
    return JSON.parse(Buffer.from(frame.subarray(1)).toString('utf8')) as T
}

describe('pure JS/TS iOS touch, keyboard, button, and orientation helpers', () => {
    it('plans US ASCII text via direct keys and Unicode/emoji/paste via clipboard paste', () => {
        expect(isUSKeyboardText('Hello, World! 123\n')).toBe(true)
        expect(isUSKeyboardText('你好世界')).toBe(false)
        expect(isUSKeyboardText('hello 🚀')).toBe(false)

        expect(planEmulatorTextInput('hello@example.com\n')).toEqual({ kind: 'keys' })
        expect(planEmulatorTextInput('你好\n\n')).toEqual({
            kind: 'paste',
            text: '你好',
            enterCount: 2,
        })
        expect(planEmulatorTextInput('line1\nline2\n', { paste: true })).toEqual({
            kind: 'paste',
            text: 'line1\nline2\n',
            enterCount: 0,
        })
    })

    it('encodes HID keyboard frames with modifiers and tag 0x06', () => {
        const cmdV = buildServeSimKeyboardFramesForCode('KeyV', { meta: true })
        expect(cmdV).toEqual([
            { type: 'down', usage: 227 },
            { type: 'down', usage: 25 },
            { type: 'up', usage: 25 },
            { type: 'up', usage: 227 },
        ])

        const upperA = buildServeSimKeyboardFramesForKey('A')
        expect(upperA).toEqual([
            { type: 'down', usage: 225 },
            { type: 'down', usage: 4 },
            { type: 'up', usage: 4 },
            { type: 'up', usage: 225 },
        ])

        const encoded = encodeServeSimKeyboardFrame({ type: 'down', usage: 40 })
        expect(decodeTaggedFrame(encoded, SERVE_SIM_KEYBOARD_MESSAGE_TAG)).toEqual({
            type: 'down',
            usage: 40,
        })
    })

    it('builds clamped touch sequences for tap, doubleTap, longPress, and swipe', () => {
        const tap = buildTapFrames(0.5, 1.4)
        expect(tap).toHaveLength(2)
        expect(decodeTaggedFrame(tap[0].frame, SERVE_SIM_TOUCH_MESSAGE_TAG)).toEqual({
            type: 'begin',
            x: 0.5,
            y: 1,
        })
        expect(decodeTaggedFrame(tap[1].frame, SERVE_SIM_TOUCH_MESSAGE_TAG)).toEqual({
            type: 'end',
            x: 0.5,
            y: 1,
        })

        const doubleTap = buildDoubleTapFrames(0.25, 0.75, 90)
        expect(doubleTap).toHaveLength(4)
        expect(doubleTap[1].delayAfterMs).toBe(90)

        const longPress = buildLongPressFrames(0.5, 0.5, 750)
        expect(longPress).toHaveLength(2)
        expect(longPress[0].delayAfterMs).toBe(750)

        const swipe = buildSwipeFrames({
            fromX: 0.5,
            fromY: 0.8,
            toX: 0.5,
            toY: 0.2,
            durationMs: 300,
            steps: 4,
        })
        expect(swipe).toHaveLength(5)
        expect(decodeTaggedFrame(swipe[0].frame, SERVE_SIM_TOUCH_MESSAGE_TAG)).toEqual({
            type: 'begin',
            x: 0.5,
            y: 0.8,
        })
        expect(decodeTaggedFrame(swipe[4].frame, SERVE_SIM_TOUCH_MESSAGE_TAG)).toEqual({
            type: 'end',
            x: 0.5,
            y: 0.2,
        })

        const custom = encodeServeSimTouchFrame({ type: 'begin', x: 0.1, y: 0.2, edge: 1 })
        expect(decodeTaggedFrame(custom, SERVE_SIM_TOUCH_MESSAGE_TAG)).toEqual({
            type: 'begin',
            x: 0.1,
            y: 0.2,
            edge: 1,
        })
    })

    it('normalizes iOS hardware buttons and orientations', () => {
        expect(normalizeIosHardwareButton('home')).toBe('home')
        expect(normalizeIosHardwareButton('recents')).toBe('app_switcher')
        expect(normalizeIosHardwareButton('app_switcher')).toBe('app_switcher')
        expect(normalizeIosHardwareButton('overview')).toBe('app_switcher')
        expect(normalizeIosHardwareButton('lock')).toBe('lock')
        expect(normalizeIosHardwareButton('volume_up')).toBe('volume-up')
        expect(normalizeIosHardwareButton('volume_down')).toBe('volume-down')
        expect(() => normalizeIosHardwareButton('unknown_btn')).toThrow(/Unsupported iOS hardware/)

        expect(normalizeIosOrientation('portrait')).toBe('portrait')
        expect(normalizeIosOrientation('landscape_left')).toBe('landscape-left')
        expect(normalizeIosOrientation('landscape_right')).toBe('landscape-right')
        expect(normalizeIosOrientation('portrait_upside_down')).toBe('portrait-upside-down')
        expect(() => normalizeIosOrientation('diagonal')).toThrow(/Unsupported iOS orientation/)
    })
})

describe('serve-sim runtime resolution, materialization, and session parsing', () => {
    let tempDir: string | undefined

    afterEach(() => {
        if (tempDir) {
            rmSync(tempDir, { recursive: true, force: true })
            tempDir = undefined
        }
    })

    it('resolves serve-sim via override, env, optional dependency, and PATH fallback', () => {
        expect(
            resolveServeSimExecutable({
                serveSimPath: '/custom/serve-sim.js',
                platform: 'linux',
            })
        ).toEqual({
            command: process.execPath,
            baseArgs: ['/custom/serve-sim.js'],
            source: 'override',
        })

        expect(
            resolveServeSimExecutable({
                env: { HAPPY_SERVE_SIM_BIN: '/opt/bin/serve-sim' },
                platform: 'linux',
            })
        ).toEqual({
            command: '/opt/bin/serve-sim',
            baseArgs: [],
            source: 'env',
        })

        expect(
            resolveServeSimExecutable({
                env: {},
                platform: 'linux',
                resolvePackageJson: () => null,
            })
        ).toEqual({
            command: 'serve-sim',
            baseArgs: [],
            source: 'path',
        })
    })

    it('materializes serve-sim keyed by version and arch and prunes stale directories', () => {
        tempDir = mkdtempSync(join(tmpdir(), 'happy-serve-sim-mat-'))
        const targetRootDir = join(tempDir, 'runtime')
        const bundleDir = join(tempDir, 'bundle')
        const nodeModulesDir = join(bundleDir, 'node_modules')
        const pkgDir = join(nodeModulesDir, 'serve-sim')

        mkdirSync(join(pkgDir, 'dist'), { recursive: true })
        mkdirSync(join(nodeModulesDir, 'ws'), { recursive: true })
        writeFileSync(
            join(pkgDir, 'package.json'),
            JSON.stringify({ name: 'serve-sim', version: '0.1.47', dependencies: { ws: '^8.0.0' } })
        )
        writeFileSync(join(pkgDir, 'dist', 'serve-sim.js'), 'export {}\n')
        writeFileSync(join(pkgDir, 'dist', 'helper.dylib'), 'x64-slice')
        writeFileSync(join(nodeModulesDir, 'ws', 'package.json'), '{"name":"ws"}')

        mkdirSync(join(targetRootDir, '0.1.40-x64'), { recursive: true })

        const x64Dir = materializeServeSimRuntime({
            bundledPackageDir: pkgDir,
            targetRootDir,
            version: '0.1.47',
            arch: 'x64',
            clearQuarantine: () => {},
        })
        expect(x64Dir).toBe(join(targetRootDir, '0.1.47-x64', 'node_modules', 'serve-sim'))
        expect(readFileSync(join(x64Dir!, 'dist', 'helper.dylib'), 'utf8')).toBe('x64-slice')
        expect(existsSync(join(targetRootDir, '0.1.40-x64'))).toBe(false)
    })

    it('parses CLI args, detached session JSON, AX URLs, and helper processes', () => {
        expect(serveSimKillArgs('UDID-1')).toEqual(['--kill=UDID-1', '-q'])
        expect(parseServeSimCommandArgs(`tap 0.5 0.5 --label "hello world" -d foo`)).toEqual([
            'tap',
            '0.5',
            '0.5',
            '--label',
            'hello world',
            '-d',
            'foo',
        ])
        expect(stripEmulatorTargetArgs(['tap', '0.5', '0.5', '-d', 'UDID-1', '--device=UDID-2'])).toEqual([
            'tap',
            '0.5',
            '0.5',
        ])

        expect(deriveAxUrlFromStreamUrl('http://127.0.0.1:8123/stream.mjpeg?raw=1')).toBe(
            'http://127.0.0.1:8123/ax'
        )
        expect(deriveAxUrlFromStreamUrl('http://127.0.0.1:8123/other')).toBeUndefined()

        const session = parseServeSimDetachedSession(
            {
                device: '11111111-2222-3333-4444-555555555555',
                url: 'http://127.0.0.1:8123',
                wsUrl: 'ws://127.0.0.1:8123/ws',
                pid: 9876,
            },
            '11111111-2222-3333-4444-555555555555',
            'hd'
        )
        expect(session).toEqual({
            deviceId: '11111111-2222-3333-4444-555555555555',
            udid: '11111111-2222-3333-4444-555555555555',
            streamUrl: 'http://127.0.0.1:8123/stream.mjpeg',
            wsUrl: 'ws://127.0.0.1:8123/ws',
            axUrl: 'http://127.0.0.1:8123/ax',
            helperPid: 9876,
            streamCodec: 'mjpeg',
            quality: 'hd',
        })

        const helpers = parseServeSimHelperProcesses(
            [
                '  123 /usr/local/bin/node /opt/serve-sim/dist/serve-sim.js --exit-on-simulator-shutdown 11111111-2222-3333-4444-555555555555',
                '  456 /opt/serve-sim-bin 11111111-2222-3333-4444-555555555555',
                '  789 /usr/bin/vim something',
            ].join('\n')
        )
        expect(helpers.map((h) => h.pid)).toEqual([123, 456])
    })
})
