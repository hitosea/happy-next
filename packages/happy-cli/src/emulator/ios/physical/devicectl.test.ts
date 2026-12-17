import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from '../types'
import {
    assertSafeCrashFileName,
    getPhysicalCrashReport,
    getPhysicalDeviceLogs,
    installPhysicalApp,
    isDevicectlAvailable,
    launchPhysicalApp,
    listPhysicalApps,
    listPhysicalCrashReports,
    listPhysicalIosDevices,
    mapDevicectlDeviceState,
    parseDevicectlDevicesJson,
    parseIosCrashProcessName,
    resolvePhysicalDevice,
    terminatePhysicalApp,
    uninstallPhysicalApp,
} from './devicectl'

const IPAD_UDID = '00008112-001E40440A23C01E'
const IPAD_COREDEVICE_ID = '283EED01-AABB-44CC-88DD-112233445566'
const IPHONE_UDID = '00008130-001234567890001E'
const IPHONE_COREDEVICE_ID = '99887766-5544-3322-1100-AABBCCDDEEFF'
const OFFLINE_UDID = '00008101-000111222333444E'

const XCODE_27_V5_JSON = JSON.stringify({
    info: { outcome: 'success', version: '5' },
    result: {
        devices: [
            // 1. Real USB-wired iPad in Xcode 27.2: disconnected + paired + wired -> booted!
            {
                identifier: IPAD_COREDEVICE_ID,
                properties: {
                    hardware: {
                        udid: IPAD_UDID,
                        deviceType: 'iPad',
                        marketingName: 'iPad Air (5th generation)',
                        productType: 'iPad13,16',
                        platform: 'iOS',
                        reality: 'physical',
                        screenDimensions: { width: 1640, height: 2360, scaleFactor: 2 },
                    },
                    connection: {
                        state: 'disconnected',
                        tunnelState: 'disconnected',
                        pairingState: 'paired',
                        transportType: 'wired',
                    },
                    software: {
                        osVersionNumber: '18.3.1',
                        platform: 'iOS',
                    },
                    state: {
                        developerModeStatus: { enabled: true },
                    },
                    device: {
                        name: 'Studio iPad Air',
                    },
                },
                hardwareProperties: {
                    udid: IPAD_UDID,
                    deviceType: 'iPad',
                    marketingName: 'iPad Air (5th generation)',
                    productType: 'iPad13,16',
                    platform: 'iOS',
                    reality: 'physical',
                },
                deviceProperties: {
                    name: 'Studio iPad Air',
                    osVersionNumber: '18.3.1',
                    developerModeStatus: 'enabled',
                },
                connectionProperties: {
                    pairingState: 'paired',
                    transportType: 'wired',
                    tunnelState: 'disconnected',
                },
            },
            // 2. Legacy Xcode 16 format iPhone with active tunnel -> booted
            {
                identifier: IPHONE_COREDEVICE_ID,
                hardwareProperties: {
                    udid: IPHONE_UDID,
                    deviceType: 'iPhone',
                    marketingName: 'iPhone 16 Pro',
                    productType: 'iPhone17,1',
                    platform: 'iOS',
                    reality: 'physical',
                },
                deviceProperties: {
                    name: 'QA iPhone 16 Pro',
                    osVersionNumber: '18.2',
                    developerModeStatus: 'disabled',
                },
                connectionProperties: {
                    pairingState: 'paired',
                    transportType: 'localNetwork',
                    tunnelState: 'connected',
                },
            },
            // 3. Previously paired iPhone currently unavailable -> offline
            {
                identifier: 'OFFLINE-CORE-ID',
                properties: {
                    hardware: {
                        udid: OFFLINE_UDID,
                        deviceType: 'iPhone',
                        marketingName: 'iPhone 14',
                        productType: 'iPhone14,7',
                        platform: 'iOS',
                        reality: 'physical',
                    },
                    connection: {
                        state: 'unavailable',
                        tunnelState: 'unavailable',
                        pairingState: 'paired',
                        transportType: 'localNetwork',
                    },
                    software: { osVersionNumber: '17.6', platform: 'iOS' },
                    device: { name: 'Away iPhone' },
                },
            },
            // 4. Physical Apple Watch (watchOS) -> MUST BE EXCLUDED
            {
                identifier: 'WATCH-CORE-ID',
                properties: {
                    hardware: {
                        udid: '00008301-WATCH0001',
                        deviceType: 'appleWatch',
                        marketingName: 'Apple Watch Series 10',
                        productType: 'Watch7,10',
                        platform: 'watchOS',
                        reality: 'physical',
                    },
                    connection: {
                        state: 'connected',
                        tunnelState: 'connected',
                        pairingState: 'paired',
                        transportType: 'localNetwork',
                    },
                    software: { osVersionNumber: '11.2', platform: 'watchOS' },
                    device: { name: 'My Watch' },
                },
            },
            // 5. Physical Apple TV (tvOS) -> MUST BE EXCLUDED
            {
                identifier: 'TV-CORE-ID',
                hardwareProperties: {
                    udid: '00008110-APPLETV01',
                    deviceType: 'appleTV',
                    platform: 'tvOS',
                    reality: 'physical',
                },
                connectionProperties: { tunnelState: 'connected', pairingState: 'paired' },
            },
            // 6. Physical Apple Vision Pro (visionOS) -> MUST BE EXCLUDED
            {
                identifier: 'VISION-CORE-ID',
                hardwareProperties: {
                    udid: '00008112-VISION01',
                    deviceType: 'realityDevice',
                    platform: 'visionOS',
                    reality: 'physical',
                },
                connectionProperties: { tunnelState: 'connected', pairingState: 'paired' },
            },
            // 7. Simulated iPhone -> MUST BE EXCLUDED
            {
                identifier: 'SIM-CORE-ID',
                properties: {
                    hardware: {
                        udid: '11111111-2222-3333-4444-555555555555',
                        deviceType: 'iPhone',
                        platform: 'iOS',
                        reality: 'simulated',
                    },
                    connection: { state: 'connected', pairingState: 'paired' },
                    software: { osVersionNumber: '18.2', platform: 'iOS' },
                    device: { name: 'Sim iPhone' },
                },
            },
        ],
    },
})

function ok(stdout = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr: '', timedOut: false }
}

function getJsonOutputPath(args: string[]): string | null {
    const idx = args.indexOf('--json-output')
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : null
}

const tempDirs: string[] = []

afterEach(async () => {
    while (tempDirs.length > 0) {
        const dir = tempDirs.pop()!
        await rm(dir, { recursive: true, force: true })
    }
})

describe('mapDevicectlDeviceState', () => {
    it('maps connected and wired/localNetwork+paired+disconnected to booted, and unavailable/unpaired to offline', () => {
        expect(mapDevicectlDeviceState({ connState: 'connected' })).toBe('booted')
        expect(mapDevicectlDeviceState({ tunnelState: 'connected' })).toBe('booted')
        expect(
            mapDevicectlDeviceState({
                connState: 'disconnected',
                tunnelState: 'disconnected',
                pairingState: 'paired',
                transportType: 'wired',
            })
        ).toBe('booted')
        expect(
            mapDevicectlDeviceState({
                tunnelState: 'disconnected',
                pairingState: 'paired',
                transportType: 'localNetwork',
            })
        ).toBe('booted')
        expect(
            mapDevicectlDeviceState({
                connState: 'unavailable',
                tunnelState: 'unavailable',
                pairingState: 'paired',
                transportType: 'localNetwork',
            })
        ).toBe('offline')
        expect(
            mapDevicectlDeviceState({
                connState: 'disconnected',
                pairingState: 'unpaired',
                transportType: 'wired',
            })
        ).toBe('offline')
    })
})

describe('parseDevicectlDevicesJson', () => {
    it('parses Xcode 27.2 JSON v5 + legacy paths, filters non-iOS & simulated devices, and maps states accurately', () => {
        const devices = parseDevicectlDevicesJson(XCODE_27_V5_JSON)
        expect(devices).toHaveLength(3)

        const ipad = devices[0]
        expect(ipad).toEqual({
            id: IPAD_UDID,
            udid: IPAD_UDID,
            coreDeviceId: IPAD_COREDEVICE_ID,
            platform: 'ios',
            kind: 'physical',
            name: 'Studio iPad Air',
            osVersion: '18.3.1',
            state: 'booted',
            model: 'iPad Air (5th generation)',
            productType: 'iPad13,16',
            transportType: 'wired',
            pairingState: 'paired',
            developerModeEnabled: true,
            resolution: { width: 1640, height: 2360 },
            scaleFactor: 2,
        })

        const iphone = devices[1]
        expect(iphone).toMatchObject({
            id: IPHONE_UDID,
            udid: IPHONE_UDID,
            coreDeviceId: IPHONE_COREDEVICE_ID,
            name: 'QA iPhone 16 Pro',
            osVersion: '18.2',
            state: 'booted',
            model: 'iPhone 16 Pro',
            productType: 'iPhone17,1',
            transportType: 'localNetwork',
            pairingState: 'paired',
            developerModeEnabled: false,
        })

        const offline = devices[2]
        expect(offline).toMatchObject({
            id: OFFLINE_UDID,
            udid: OFFLINE_UDID,
            name: 'Away iPhone',
            state: 'offline',
        })
    })
})

describe('devicectl commands', () => {
    it('returns false for isDevicectlAvailable on non-macOS without running commands', async () => {
        const runner = vi.fn<ProcessRunner>()
        expect(await isDevicectlAvailable({ platform: 'linux', runner })).toBe(false)
        expect(runner).not.toHaveBeenCalled()
    })

    it('writes and cleans up temp --json-output file when listing devices', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'happy-devicectl-test-'))
        tempDirs.push(dir)

        let capturedTmpFile: string | null = null
        const runner: ProcessRunner = async (opts: ProcessRunOptions) => {
            expect(opts.program).toBe('xcrun')
            expect(opts.args.slice(0, 3)).toEqual(['devicectl', 'list', 'devices'])
            capturedTmpFile = getJsonOutputPath(opts.args)
            expect(capturedTmpFile).toBeTruthy()
            await writeFile(capturedTmpFile!, XCODE_27_V5_JSON, 'utf8')
            return ok('noisy stdout warning that should be ignored')
        }

        const devices = await listPhysicalIosDevices({
            platform: 'darwin',
            runner,
            tempDir: dir,
        })

        expect(devices).toHaveLength(3)
        expect(capturedTmpFile).toBeTruthy()
        expect(existsSync(capturedTmpFile!)).toBe(false)
    })

    it('resolves physical devices by UDID, coreDeviceId, or name', async () => {
        const runner: ProcessRunner = async (opts) => {
            const outPath = getJsonOutputPath(opts.args)
            if (outPath) {
                await writeFile(outPath, XCODE_27_V5_JSON, 'utf8')
            }
            return ok()
        }

        const byUdid = await resolvePhysicalDevice(IPAD_UDID, { platform: 'darwin', runner })
        expect(byUdid.udid).toBe(IPAD_UDID)

        const byCoreId = await resolvePhysicalDevice(IPAD_COREDEVICE_ID, {
            platform: 'darwin',
            runner,
        })
        expect(byCoreId.udid).toBe(IPAD_UDID)

        const byName = await resolvePhysicalDevice('qa iphone 16 pro', {
            platform: 'darwin',
            runner,
        })
        expect(byName.udid).toBe(IPHONE_UDID)

        await expect(
            resolvePhysicalDevice('Missing Device', { platform: 'darwin', runner })
        ).rejects.toMatchObject({ code: 'emulator_device_not_found' })
    })

    it('manages physical apps: install, launch (with PID), list, terminate (PID lookup), uninstall', async () => {
        const calls: string[][] = []
        const runner: ProcessRunner = async (opts) => {
            calls.push(opts.args)
            const outPath = getJsonOutputPath(opts.args)

            if (opts.args[2] === 'info' && opts.args[3] === 'apps' && outPath) {
                await writeFile(
                    outPath,
                    JSON.stringify({
                        result: {
                            apps: [
                                {
                                    bundleIdentifier: 'com.example.app',
                                    name: 'Example App',
                                    version: '2.1.0',
                                    internal: false,
                                    url: 'file:///private/var/containers/Bundle/Application/UUID/Example.app/',
                                },
                                {
                                    bundleIdentifier: 'com.apple.Preferences',
                                    name: 'Settings',
                                    internal: true,
                                },
                            ],
                        },
                    }),
                    'utf8'
                )
                return ok()
            }

            if (opts.args[2] === 'info' && opts.args[3] === 'processes' && outPath) {
                await writeFile(
                    outPath,
                    JSON.stringify({
                        result: {
                            runningProcesses: [
                                {
                                    processIdentifier: 4321,
                                    executable:
                                        'file:///private/var/containers/Bundle/Application/UUID/Example.app/Example',
                                },
                            ],
                        },
                    }),
                    'utf8'
                )
                return ok()
            }

            if (opts.args[2] === 'process' && opts.args[3] === 'launch') {
                return ok('Launched application com.example.app with PID 9876.')
            }

            return ok()
        }

        const ctx = { platform: 'darwin' as const, runner }

        await installPhysicalApp(IPAD_COREDEVICE_ID, '/tmp/Example.ipa', ctx)
        expect(calls[0]).toEqual([
            'devicectl',
            'device',
            'install',
            'app',
            '--device',
            IPAD_COREDEVICE_ID,
            '/tmp/Example.ipa',
        ])

        const launchRes = await launchPhysicalApp(
            IPAD_COREDEVICE_ID,
            'com.example.app',
            { terminateRunning: true, env: { FOO: 'bar' }, args: ['--debug'] },
            ctx
        )
        expect(launchRes).toEqual({
            bundleId: 'com.example.app',
            pid: 9876,
            rawOutput: 'Launched application com.example.app with PID 9876.',
        })

        const apps = await listPhysicalApps(IPAD_COREDEVICE_ID, ctx)
        expect(apps).toHaveLength(2)
        expect(apps[0]).toMatchObject({
            bundleId: 'com.example.app',
            name: 'Example App',
            version: '2.1.0',
            applicationType: 'User',
        })
        expect(apps[1].applicationType).toBe('System')

        await terminatePhysicalApp(IPAD_COREDEVICE_ID, 'com.example.app', ctx)
        expect(calls.some((args) => args.includes('terminate') && args.includes('4321'))).toBe(
            true
        )

        await uninstallPhysicalApp(IPAD_COREDEVICE_ID, 'com.example.app', ctx)
        expect(calls.at(-1)).toEqual([
            'devicectl',
            'device',
            'uninstall',
            'app',
            '--device',
            IPAD_COREDEVICE_ID,
            'com.example.app',
        ])
    })

    it('captures device logs via idevicesyslog or throws a clear error when unavailable', async () => {
        const logRunner: ProcessRunner = async (opts) => {
            if (opts.program === '/opt/homebrew/bin/idevicesyslog') {
                return {
                    code: null,
                    signal: 'SIGTERM',
                    stdout: 'Dec 17 00:01:00 iPad SpringBoard[100]: hello\nDec 17 00:01:01 iPad App[200]: world\n',
                    stderr: '',
                    timedOut: true,
                }
            }
            return { code: 1, signal: null, stdout: '', stderr: '', timedOut: false }
        }

        const logs = await getPhysicalDeviceLogs(
            IPAD_UDID,
            { predicate: 'App', limit: 10 },
            {
                platform: 'darwin',
                runner: logRunner,
                existsSync: (p) => p === '/opt/homebrew/bin/idevicesyslog',
            }
        )
        expect(logs).toBe('Dec 17 00:01:01 iPad App[200]: world')

        const missingRunner: ProcessRunner = async () => ({
            code: 1,
            signal: null,
            stdout: '',
            stderr: '',
            timedOut: false,
        })
        await expect(
            getPhysicalDeviceLogs(
                IPAD_UDID,
                {},
                {
                    platform: 'darwin',
                    runner: missingRunner,
                    existsSync: () => false,
                }
            )
        ).rejects.toThrow(/idevicesyslog/i)
    })

    it('lists and filters physical iOS crash reports from devicectl systemCrashLogs', async () => {
        expect(parseIosCrashProcessName('Aweme.diskwrites_resource-2026-12-17-073303.ips')).toBe(
            'Aweme.diskwrites_resource'
        )
        expect(parseIosCrashProcessName('SpringBoard_2026-12-17-073303_iPhone.crash')).toBe(
            'SpringBoard'
        )

        let capturedArgs: string[] = []
        const runner: ProcessRunner = async (opts) => {
            capturedArgs = opts.args
            return ok(
                JSON.stringify({
                    info: { outcome: 'success' },
                    result: {
                        files: [
                            {
                                name: 'Retired',
                                resources: { isDirectory: true, lastModDate: '2026-12-17T08:00:00Z' },
                            },
                            {
                                name: 'notes.txt',
                                resources: { isDirectory: false, fileSize: 120, lastModDate: '2026-12-17T08:00:00Z' },
                            },
                            {
                                name: 'OlderApp-2026-12-16-010000.crash',
                                resources: { isDirectory: false, fileSize: 400, lastModDate: '2026-12-16T01:00:00Z' },
                            },
                            {
                                name: 'Aweme.diskwrites_resource-2026-12-17-073303.ips',
                                resources: { isDirectory: false, fileSize: 2048, lastModDate: '2026-12-17T07:33:03Z' },
                            },
                            {
                                name: 'Aweme-2026-12-17-060000.ips',
                                resources: { isDirectory: false, fileSize: 1024, lastModDate: '2026-12-17T06:00:00Z' },
                            },
                        ],
                    },
                })
            )
        }

        const all = await listPhysicalCrashReports(IPAD_COREDEVICE_ID, {
            platform: 'darwin',
            runner,
        })
        expect(capturedArgs).toEqual([
            'devicectl',
            'device',
            'info',
            'files',
            '--device',
            IPAD_COREDEVICE_ID,
            '--domain-type',
            'systemCrashLogs',
            '--json-output',
            '-',
        ])
        expect(all).toEqual([
            {
                id: 'Aweme.diskwrites_resource-2026-12-17-073303.ips',
                processName: 'Aweme.diskwrites_resource',
                timestamp: '2026-12-17T07:33:03Z',
                sizeBytes: 2048,
            },
            {
                id: 'Aweme-2026-12-17-060000.ips',
                processName: 'Aweme',
                timestamp: '2026-12-17T06:00:00Z',
                sizeBytes: 1024,
            },
            {
                id: 'OlderApp-2026-12-16-010000.crash',
                processName: 'OlderApp',
                timestamp: '2026-12-16T01:00:00Z',
                sizeBytes: 400,
            },
        ])

        const filtered = await listPhysicalCrashReports(IPAD_COREDEVICE_ID, {
            platform: 'darwin',
            runner,
            processName: 'aweme',
            limit: 1,
        })
        expect(filtered).toHaveLength(1)
        expect(filtered[0].id).toBe('Aweme.diskwrites_resource-2026-12-17-073303.ips')
    })

    it('copies physical iOS crash report with maxBytes truncation, temp cleanup, and path traversal protection', async () => {
        for (const badId of ['../secret', 'foo/bar.ips', 'foo\\bar.ips', 'bad\0.ips', '..']) {
            expect(() => assertSafeCrashFileName(badId)).toThrow(/Invalid crash report identifier/)
            await expect(
                getPhysicalCrashReport(IPAD_COREDEVICE_ID, badId, { platform: 'darwin' })
            ).rejects.toMatchObject({ code: 'emulator_invalid_argument' })
        }

        const baseTmp = await mkdtemp(join(tmpdir(), 'happy-crash-parent-'))
        tempDirs.push(baseTmp)

        let copiedDest: string | null = null
        const runner: ProcessRunner = async (opts) => {
            expect(opts.args.slice(0, 9)).toEqual([
                'devicectl',
                'device',
                'copy',
                'from',
                '--device',
                IPAD_COREDEVICE_ID,
                '--domain-type',
                'systemCrashLogs',
                '--source',
            ])
            const destIdx = opts.args.indexOf('--destination')
            copiedDest = opts.args[destIdx + 1]
            await writeFile(
                copiedDest,
                '{"timestamp":"2026-12-17 07:33:03 +0000"}\nLINE-A-0123456789\nLINE-B-9876543210',
                'utf8'
            )
            return ok()
        }

        const report = await getPhysicalCrashReport(
            IPAD_COREDEVICE_ID,
            'Aweme-2026-12-17-073303.ips',
            {
                platform: 'darwin',
                runner,
                tempDir: baseTmp,
                maxBytes: 48,
            }
        )
        expect(report.id).toBe('Aweme-2026-12-17-073303.ips')
        expect(report.processName).toBe('Aweme')
        expect(report.timestamp).toBe('2026-12-17 07:33:03 +0000')
        expect(report.truncated).toBe(true)
        expect(Buffer.byteLength(report.content, 'utf8')).toBeLessThanOrEqual(48)
        expect(copiedDest).toBeTruthy()
        expect(existsSync(copiedDest!)).toBe(false)
    })
})
