import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { IosEmulatorBackend } from './backend'
import { IOS_EMULATOR_MESSAGES } from './errors'
import type { TimedServeSimFrame } from './input'
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from './types'

const UDID = '11111111-2222-3333-4444-555555555555'

const SIMCTL_ONE_BOOTED = JSON.stringify({
    devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
            {
                udid: UDID,
                name: 'iPhone 16 Pro',
                state: 'Booted',
                isAvailable: true,
            },
        ],
    },
})

function ok(stdout = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr: '', timedOut: false }
}

describe('IosEmulatorBackend non-macOS graceful fallback', () => {
    it('reports unavailable on Linux and Windows without crashing or spawning tools', async () => {
        const runner = vi.fn<ProcessRunner>()

        for (const nonMac of ['linux', 'win32'] as const) {
            const backend = new IosEmulatorBackend({ platform: nonMac, runner })
            expect(backend.isSupportedOnHost()).toBe(false)

            const availability = await backend.checkAvailability()
            expect(availability).toEqual({
                available: false,
                reason: IOS_EMULATOR_MESSAGES.requiresMacos,
                devices: [],
                simctlAvailable: false,
                serveSimAvailable: false,
                ffmpegAvailable: false,
                h264VideotoolboxAvailable: false,
                h264Encoder: null,
            })

            expect(await backend.listDevices()).toEqual([])
            expect(await backend.ownsDevice(UDID)).toBe(false)

            await expect(backend.boot(UDID)).rejects.toMatchObject({
                code: 'emulator_not_macos',
            })
            await expect(backend.tap(UDID, 0.5, 0.5)).rejects.toMatchObject({
                code: 'emulator_not_macos',
            })
        }

        expect(runner).not.toHaveBeenCalled()
    })
})

describe('IosEmulatorBackend macOS flows (mocked)', () => {
    it('reports structured availability across simctl, devices, and serve-sim states', async () => {
        const readyRunner: ProcessRunner = async (opts) => {
            if (opts.program === 'xcrun' && opts.args[1] === 'list') {
                return ok(SIMCTL_ONE_BOOTED)
            }
            if (opts.program === 'serve-sim' && opts.args[0] === '--help') {
                return ok('Usage: serve-sim ...')
            }
            return ok()
        }

        const backend = new IosEmulatorBackend({
            platform: 'darwin',
            runner: readyRunner,
            resolveServeSimPackageJson: () => null,
            probeFfmpeg: async () => ({
                available: true,
                path: '/opt/homebrew/bin/ffmpeg',
                h264Videotoolbox: true,
                libx264: true,
                preferredEncoder: 'h264_videotoolbox',
            }),
        })
        const avail = await backend.checkAvailability()
        expect(avail.available).toBe(true)
        expect(avail.simctlAvailable).toBe(true)
        expect(avail.serveSimAvailable).toBe(true)
        expect(avail.ffmpegAvailable).toBe(true)
        expect(avail.ffmpegPath).toBe('/opt/homebrew/bin/ffmpeg')
        expect(avail.h264VideotoolboxAvailable).toBe(true)
        expect(avail.h264Encoder).toBe('h264_videotoolbox')
        expect(avail.devices).toHaveLength(1)
        expect(avail.devices[0].osVersion).toBe('18.2')

        // Missing serve-sim binary
        const noServeSimBackend = new IosEmulatorBackend({
            platform: 'darwin',
            resolveServeSimPackageJson: () => null,
            probeFfmpeg: async () => ({
                available: false,
                h264Videotoolbox: false,
                libx264: false,
                preferredEncoder: null,
            }),
            runner: async (opts) => {
                if (opts.program === 'xcrun') {
                    return ok(SIMCTL_ONE_BOOTED)
                }
                const err = new Error('spawn serve-sim ENOENT') as NodeJS.ErrnoException
                err.code = 'ENOENT'
                throw err
            },
        })
        const missingServeSim = await noServeSimBackend.checkAvailability()
        expect(missingServeSim.available).toBe(false)
        expect(missingServeSim.simctlAvailable).toBe(true)
        expect(missingServeSim.serveSimAvailable).toBe(false)
        expect(missingServeSim.ffmpegAvailable).toBe(false)
        expect(missingServeSim.h264VideotoolboxAvailable).toBe(false)
        expect(missingServeSim.h264Encoder).toBeNull()
        expect(missingServeSim.reason).toContain('serve-sim')
    })

    it('recovers once from a wedged missing-framebuffer boot and tracks active sessions + quality', async () => {
        let detachAttempts = 0
        const calls: string[] = []
        const runner: ProcessRunner = async (opts) => {
            calls.push(`${opts.program} ${opts.args.join(' ')}`)
            if (opts.program === 'xcrun' && opts.args[1] === 'list') {
                return ok(SIMCTL_ONE_BOOTED)
            }
            if (opts.program === 'serve-sim' && opts.args[0] === '--detach') {
                detachAttempts += 1
                if (detachAttempts === 1) {
                    return {
                        code: 1,
                        signal: null,
                        stdout: '',
                        stderr: 'Error: No framebuffer display descriptor found',
                        timedOut: false,
                    }
                }
                return ok(
                    JSON.stringify({
                        device: UDID,
                        streamUrl: 'http://127.0.0.1:9100/stream.mjpeg',
                        wsUrl: 'ws://127.0.0.1:9100/ws',
                        pid: 4321,
                    })
                )
            }
            if (opts.program === 'ps') {
                return ok(`4321 /usr/local/bin/serve-sim --exit-on-simulator-shutdown ${UDID}`)
            }
            return ok()
        }

        const backend = new IosEmulatorBackend({
            platform: 'darwin',
            runner,
            resolveServeSimPackageJson: () => null,
            waitForEndpointReady: async () => true,
        })

        const session = await backend.startSession(UDID, {
            quality: 'hd',
            hideSimulatorApp: false,
        })
        expect(detachAttempts).toBe(2)
        expect(calls.some((c) => c === `xcrun simctl shutdown ${UDID}`)).toBe(true)
        expect(session.quality).toBe('hd')
        expect(session.axUrl).toBe('http://127.0.0.1:9100/ax')

        const updated = backend.setQuality(UDID, 'hd60')
        expect(updated).toEqual({
            preset: 'hd60',
            maxHeight: 1440,
            fps: 60,
            bitRateBps: 5_000_000,
            jpegQuality: 88,
        })
        expect(backend.getSession(UDID)?.quality).toBe('hd60')

        await backend.stopSession(UDID)
        expect(backend.getSession(UDID)).toBeNull()
        expect(calls.some((c) => c === `serve-sim --kill=${UDID} -q`)).toBe(true)
    })

    it('dispatches tap, doubleTap, longPress, swipe, gesture, typeText (ASCII & Unicode), pressKey, button, rotate, and AX tree', async () => {
        const sentWsBatches: { wsUrl: string; frames: readonly (Uint8Array | TimedServeSimFrame)[] }[] = []
        const execLog: ProcessRunOptions[] = []
        let clipboard = ''

        const runner: ProcessRunner = async (opts) => {
            execLog.push(opts)
            if (opts.program === 'xcrun' && opts.args[1] === 'list') {
                return ok(SIMCTL_ONE_BOOTED)
            }
            if (opts.program === 'xcrun' && opts.args[1] === 'pbcopy') {
                clipboard = opts.input?.toString() ?? ''
                return ok()
            }
            if (opts.program === 'xcrun' && opts.args[1] === 'pbpaste') {
                return ok(clipboard)
            }
            if (opts.program === 'serve-sim' && opts.args[0] === '--detach') {
                return ok(
                    JSON.stringify({
                        device: UDID,
                        streamUrl: 'http://127.0.0.1:9101/stream.mjpeg',
                        wsUrl: 'ws://127.0.0.1:9101/ws',
                        pid: 5555,
                    })
                )
            }
            if (opts.program === 'ps') {
                return ok(`5555 /usr/local/bin/serve-sim --exit-on-simulator-shutdown ${UDID}`)
            }
            return ok()
        }

        const backend = new IosEmulatorBackend({
            platform: 'darwin',
            runner,
            resolveServeSimPackageJson: () => null,
            waitForEndpointReady: async () => true,
            sendFrames: async (wsUrl, frames) => {
                sentWsBatches.push({ wsUrl, frames })
            },
            fetchFn: async () =>
                new Response(
                    JSON.stringify([
                        {
                            role_description: 'application',
                            AXLabel: 'Root',
                            frame: { x: 0, y: 0, width: 390, height: 844 },
                        },
                    ]),
                    { status: 200 }
                ),
        })

        await backend.startSession(UDID, { hideSimulatorApp: false })

        await backend.tap(UDID, 0.5, 0.5)
        expect(execLog.some((c) => c.program === 'serve-sim' && c.args[0] === 'tap')).toBe(true)

        await backend.doubleTap(UDID, 0.3, 0.4)
        await backend.longPress(UDID, 0.3, 0.4, { durationMs: 700 })
        await backend.swipe(UDID, { fromX: 0.5, fromY: 0.8, toX: 0.5, toY: 0.2 })
        await backend.gesture(UDID, [
            { type: 'begin', x: 0.1, y: 0.1 },
            { type: 'end', x: 0.1, y: 0.1 },
        ])

        // US ASCII -> serve-sim type
        await backend.typeText(UDID, 'hello world')
        expect(
            execLog.some(
                (c) =>
                    c.program === 'serve-sim' &&
                    c.args.join(' ') === `type -d ${UDID} -- hello world`
            )
        ).toBe(true)

        // Unicode -> clipboard pbcopy + Cmd+V over WebSocket (pure JS/TS, no native keyboard addon)
        await backend.typeText(UDID, '你好\n')
        expect(clipboard).toBe('你好')

        await backend.pressKey(UDID, 'Escape')
        await backend.button(UDID, 'volume_up')
        await backend.rotate(UDID, 'landscape_left')

        expect(
            execLog.some(
                (c) =>
                    c.program === 'serve-sim' &&
                    c.args.join(' ') === `button volume-up -d ${UDID}`
            )
        ).toBe(true)
        expect(
            execLog.some(
                (c) =>
                    c.program === 'serve-sim' &&
                    c.args.join(' ') === `rotate landscape-left -d ${UDID}`
            )
        ).toBe(true)

        // doubleTap + longPress + swipe + gesture + Unicode Cmd+V/Enter + Escape = 6 WS batches
        expect(sentWsBatches).toHaveLength(6)

        const axTree = await backend.getAccessibilityTree(UDID)
        expect(axTree).toHaveLength(1)
        expect(axTree[0].label).toBe('Root')
    })

    it('lists and reads simulator crash reports from DiagnosticReports with filtering, truncation, and path traversal checks', async () => {
        const missingBackend = new IosEmulatorBackend({
            platform: 'darwin',
            diagnosticReportsDir: join(tmpdir(), `happy-missing-diag-${Date.now()}`),
        })
        expect(await missingBackend.listCrashReports(UDID)).toEqual([])

        const diagDir = await mkdtemp(join(tmpdir(), 'happy-sim-diag-'))
        try {
            const olderFile = join(diagDir, 'DemoApp-2026-12-16-010000.crash')
            const newerFile = join(diagDir, 'MyApp-2026-12-17-073303.ips')
            const ignoredFile = join(diagDir, 'readme.txt')
            await writeFile(olderFile, 'older crash body', 'utf8')
            await writeFile(newerFile, '0123456789abcdefghijklmnopqrstuvwxyz', 'utf8')
            await writeFile(ignoredFile, 'not a crash', 'utf8')

            await utimes(olderFile, new Date('2026-12-16T01:00:00Z'), new Date('2026-12-16T01:00:00Z'))
            await utimes(newerFile, new Date('2026-12-17T07:33:03Z'), new Date('2026-12-17T07:33:03Z'))

            const backend = new IosEmulatorBackend({
                platform: 'darwin',
                diagnosticReportsDir: diagDir,
            })

            const list = await backend.listCrashReports(UDID)
            expect(list.map((c) => c.id)).toEqual([
                'MyApp-2026-12-17-073303.ips',
                'DemoApp-2026-12-16-010000.crash',
            ])
            expect(list[0].processName).toBe('MyApp')

            const filtered = await backend.listCrashReports(UDID, { processName: 'demo', limit: 5 })
            expect(filtered).toHaveLength(1)
            expect(filtered[0].id).toBe('DemoApp-2026-12-16-010000.crash')

            const report = await backend.getCrashReport(UDID, 'MyApp-2026-12-17-073303.ips', {
                maxBytes: 10,
            })
            expect(report.content).toBe('0123456789')
            expect(report.truncated).toBe(true)
            expect(report.processName).toBe('MyApp')

            await expect(backend.getCrashReport(UDID, '../etc/passwd')).rejects.toMatchObject({
                code: 'emulator_invalid_argument',
            })
        } finally {
            await rm(diagDir, { recursive: true, force: true })
        }
    })
})
