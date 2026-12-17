import { writeFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { IosEmulatorError } from './errors'
import {
    captureSimctlScreenshot,
    checkSimctlAvailable,
    ensureSimulatorBooted,
    getSimulatorClipboard,
    getSimulatorLogs,
    installSimulatorApp,
    isDeviceHubInputActive,
    launchSimulatorApp,
    listSimulatorApps,
    listSimulatorDevices,
    mapSimctlState,
    openSimulatorUrl,
    parseOsVersionFromRuntime,
    parseSimctlDevicesJson,
    parseSimctlListAppsOutput,
    resolveSimulatorUdid,
    setSimulatorClipboard,
    setSimulatorPrivacyPermission,
    shutdownSimulatorDevice,
    SimulatorBootOwnership,
    terminateSimulatorApp,
    uninstallSimulatorApp,
} from './simctl'
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from './types'

const SAMPLE_SIMCTL_JSON = JSON.stringify({
    devices: {
        'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
            {
                udid: '11111111-2222-3333-4444-555555555555',
                name: 'iPhone 16',
                state: 'Booted',
                isAvailable: true,
                lastBootedAt: '2026-12-16T08:00:00Z',
                deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
            },
            {
                udid: 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE',
                name: 'iPhone 16 Pro',
                state: 'Shutdown',
                isAvailable: true,
            },
            {
                udid: '99999999-8888-7777-6666-555555555555',
                name: 'iPhone 15',
                state: 'Booting',
                isAvailable: true,
            },
            {
                udid: '00000000-1111-2222-3333-444444444444',
                name: 'Unavailable Device',
                state: 'Shutdown',
                isAvailable: false,
                availabilityError: 'runtime profile not found',
            },
        ],
        'com.apple.CoreSimulator.SimRuntime.watchOS-11-1': [
            {
                udid: 'WWWWWWWW-1111-2222-3333-444444444444',
                name: 'Apple Watch Series 10',
                state: 'Shutdown',
                isAvailable: true,
            },
        ],
    },
})

function okResult(stdout = '', stderr = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr, timedOut: false }
}

describe('simctl parsing and utilities', () => {
    it('extracts osVersion from CoreSimulator runtime identifiers', () => {
        expect(parseOsVersionFromRuntime('com.apple.CoreSimulator.SimRuntime.iOS-18-2')).toBe('18.2')
        expect(parseOsVersionFromRuntime('com.apple.CoreSimulator.SimRuntime.iOS-17-5-1')).toBe(
            '17.5.1'
        )
        expect(parseOsVersionFromRuntime('iOS 18.0')).toBe('18.0')
        expect(parseOsVersionFromRuntime('')).toBe('unknown')
    })

    it('maps simctl device states onto canonical booted | shutdown | offline', () => {
        expect(mapSimctlState('Booted', true)).toBe('booted')
        expect(mapSimctlState('Shutdown', true)).toBe('shutdown')
        expect(mapSimctlState('Booting', true)).toBe('offline')
        expect(mapSimctlState('Shutting Down', true)).toBe('offline')
        expect(mapSimctlState('Booted', false)).toBe('offline')
    })

    it('parses simctl list devices available JSON into canonical IosSimulatorDevice shape', () => {
        const devices = parseSimctlDevicesJson(SAMPLE_SIMCTL_JSON)
        expect(devices).toHaveLength(3)
        expect(devices[0]).toEqual({
            id: '11111111-2222-3333-4444-555555555555',
            platform: 'ios',
            kind: 'simulator',
            name: 'iPhone 16',
            osVersion: '18.2',
            state: 'booted',
            udid: '11111111-2222-3333-4444-555555555555',
            runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-18-2',
            isAvailable: true,
            lastUsedAt: '2026-12-16T08:00:00Z',
            deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
        })
        expect(devices[1].state).toBe('shutdown')
        expect(devices[2].state).toBe('offline')

        const all = parseSimctlDevicesJson(SAMPLE_SIMCTL_JSON, {
            includeUnavailable: true,
            iosOnly: false,
        })
        expect(all).toHaveLength(5)
        expect(all.find((d) => d.name === 'Unavailable Device')?.state).toBe('offline')
    })

    it('throws IosEmulatorError on malformed simctl JSON', () => {
        expect(() => parseSimctlDevicesJson('{bad json')).toThrow(IosEmulatorError)
    })

    it('parses both JSON and OpenStep plist output for simctl listapps', () => {
        const jsonOutput = JSON.stringify({
            'com.example.demo': {
                CFBundleIdentifier: 'com.example.demo',
                CFBundleDisplayName: 'Demo App',
                CFBundleShortVersionString: '1.2.3',
                ApplicationType: 'User',
                Bundle: 'file:///Apps/Demo.app',
            },
        })
        expect(parseSimctlListAppsOutput(jsonOutput)).toEqual([
            {
                bundleId: 'com.example.demo',
                name: 'Demo App',
                version: '1.2.3',
                applicationType: 'User',
                bundlePath: 'file:///Apps/Demo.app',
            },
        ])

        const plistOutput = `{
            "com.example.plist" = {
                ApplicationType = User;
                Bundle = "file:///Apps/PlistApp.app/";
                CFBundleDisplayName = "Plist App";
                CFBundleIdentifier = "com.example.plist";
                CFBundleShortVersionString = "2.0";
                GroupContainers = {
                    "group.com.example" = "/tmp/group";
                };
            };
        }`
        expect(parseSimctlListAppsOutput(plistOutput)).toEqual([
            {
                bundleId: 'com.example.plist',
                name: 'Plist App',
                version: '2.0',
                applicationType: 'User',
                bundlePath: 'file:///Apps/PlistApp.app/',
            },
        ])
    })
})

describe('simctl operations with mocked runner', () => {
    it('gracefully handles non-macOS hosts', async () => {
        const runner = vi.fn<ProcessRunner>()
        expect(await listSimulatorDevices({ platform: 'linux', runner })).toEqual([])
        expect(await checkSimctlAvailable({ platform: 'win32', runner })).toBe(false)
        await expect(
            shutdownSimulatorDevice('11111111-2222-3333-4444-555555555555', {
                platform: 'linux',
                runner,
            })
        ).rejects.toMatchObject({ code: 'emulator_not_macos' })
        expect(runner).not.toHaveBeenCalled()
    })

    it('resolves exact device name before substring match', async () => {
        const runner: ProcessRunner = async () => okResult(SAMPLE_SIMCTL_JSON)
        const udid = await resolveSimulatorUdid('iPhone 16', { platform: 'darwin', runner })
        expect(udid).toBe('11111111-2222-3333-4444-555555555555')

        const direct = await resolveSimulatorUdid('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE', {
            platform: 'darwin',
            runner,
        })
        expect(direct).toBe('AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE')

        await expect(
            resolveSimulatorUdid('Nonexistent Phone', { platform: 'darwin', runner })
        ).rejects.toMatchObject({ code: 'emulator_device_not_found' })
    })

    it('boots shutdown devices, tracks ownership, and ignores already-shutdown', async () => {
        const udid = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE'
        let booted = false
        const calls: string[][] = []
        const runner: ProcessRunner = async (opts) => {
            calls.push([opts.program, ...opts.args])
            if (opts.args[1] === 'list') {
                return okResult(
                    JSON.stringify({
                        devices: {
                            'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
                                {
                                    udid,
                                    name: 'iPhone 16 Pro',
                                    state: booted ? 'Booted' : 'Shutdown',
                                    isAvailable: true,
                                },
                            ],
                        },
                    })
                )
            }
            if (opts.args[1] === 'boot') {
                booted = true
                return okResult()
            }
            if (opts.args[1] === 'shutdown') {
                booted = false
                return {
                    code: 149,
                    signal: null,
                    stdout: '',
                    stderr: 'Unable to shutdown device in current state: Shutdown',
                    timedOut: false,
                }
            }
            return okResult()
        }

        const ownership = new SimulatorBootOwnership({
            platform: 'darwin',
            runner,
            bootTimeoutMs: 500,
            pollIntervalMs: 10,
        })
        const didBoot = await ownership.boot(udid)
        expect(didBoot).toBe(true)
        expect(ownership.hasOwnership(udid)).toBe(true)

        // Already booted returns false
        const secondBoot = await ensureSimulatorBooted(udid, {
            platform: 'darwin',
            runner,
            bootTimeoutMs: 200,
            pollIntervalMs: 10,
        })
        expect(secondBoot).toBe(false)

        await ownership.shutdown(udid, { onlyIfBootedByBackend: true })
        expect(ownership.hasOwnership(udid)).toBe(false)
        expect(calls.some((c) => c.join(' ') === `xcrun simctl boot ${udid}`)).toBe(true)
        expect(calls.some((c) => c.join(' ') === `xcrun simctl shutdown ${udid}`)).toBe(true)
    })

    it('runs app install, launch (with SIMCTL_CHILD env + PID), terminate, uninstall, and list', async () => {
        const udid = '11111111-2222-3333-4444-555555555555'
        const captured: ProcessRunOptions[] = []
        const runner: ProcessRunner = async (opts) => {
            captured.push(opts)
            if (opts.args[1] === 'launch') {
                return okResult('com.example.app: 4242\n')
            }
            if (opts.args[1] === 'listapps') {
                return okResult('{"com.example.app":{"CFBundleDisplayName":"Example"}}')
            }
            if (opts.program === 'plutil') {
                return okResult(opts.input?.toString() ?? '{}')
            }
            return okResult()
        }

        await installSimulatorApp(udid, '/tmp/Example.app', { platform: 'darwin', runner })
        const launch = await launchSimulatorApp(
            udid,
            'com.example.app',
            { terminateRunning: true, args: ['--mode', 'test'], env: { FOO: 'bar' } },
            { platform: 'darwin', runner }
        )
        expect(launch).toEqual({
            bundleId: 'com.example.app',
            pid: 4242,
            rawOutput: 'com.example.app: 4242',
        })
        const launchCall = captured.find((c) => c.args[1] === 'launch')
        expect(launchCall?.args).toEqual([
            'simctl',
            'launch',
            '--terminate-running-process',
            udid,
            'com.example.app',
            '--mode',
            'test',
        ])
        expect(launchCall?.env?.SIMCTL_CHILD_FOO).toBe('bar')

        await terminateSimulatorApp(udid, 'com.example.app', { platform: 'darwin', runner })
        await uninstallSimulatorApp(udid, 'com.example.app', { platform: 'darwin', runner })
        const apps = await listSimulatorApps(udid, { platform: 'darwin', runner })
        expect(apps).toEqual([{ bundleId: 'com.example.app', name: 'Example' }])
    })

    it('runs privacy permissions, openUrl, clipboard, logs, screenshot, and Device Hub check', async () => {
        const udid = '11111111-2222-3333-4444-555555555555'
        let clipboardText = ''
        const runner: ProcessRunner = async (opts) => {
            if (opts.args[1] === 'pbcopy') {
                clipboardText = opts.input?.toString() ?? ''
                return okResult()
            }
            if (opts.args[1] === 'pbpaste') {
                return okResult(clipboardText)
            }
            if (opts.args[1] === 'io' && opts.args[3] === 'screenshot') {
                const targetPath = opts.args[5]
                writeFileSync(targetPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
                return okResult()
            }
            if (opts.args[1] === 'spawn' && opts.args[3] === 'log') {
                return okResult('line1\nline2\nline3\n')
            }
            if (opts.args[1] === 'spawn' && opts.args[3] === 'notifyutil') {
                return okResult('com.apple.coredevice.dtuhidd.active 1\n')
            }
            return okResult()
        }

        await setSimulatorPrivacyPermission(udid, 'grant', 'camera', 'com.example.app', {
            platform: 'darwin',
            runner,
        })
        await expect(
            setSimulatorPrivacyPermission(udid, 'grant', 'camera', undefined, {
                platform: 'darwin',
                runner,
            })
        ).rejects.toMatchObject({ code: 'emulator_invalid_argument' })

        await openSimulatorUrl(udid, 'https://example.com/deep', { platform: 'darwin', runner })

        await setSimulatorClipboard(udid, '你好 Happy 🚀', { platform: 'darwin', runner })
        expect(await getSimulatorClipboard(udid, { platform: 'darwin', runner })).toBe(
            '你好 Happy 🚀'
        )

        const logs = await getSimulatorLogs(
            udid,
            { last: '2m', level: 'debug', predicate: 'subsystem == "com.example"', limit: 2 },
            { platform: 'darwin', runner }
        )
        expect(logs).toBe('line2\nline3')

        const shot = await captureSimctlScreenshot(udid, {
            platform: 'darwin',
            runner,
            format: 'png',
        })
        expect(shot.mimeType).toBe('image/png')
        expect(shot.source).toBe('simctl')
        expect(shot.data).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]))

        expect(await isDeviceHubInputActive(udid, { platform: 'darwin', runner })).toBe(true)
    })
})
