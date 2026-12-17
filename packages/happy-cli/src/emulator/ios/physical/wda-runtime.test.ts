import { EventEmitter } from 'node:events'
import type { ChildProcess } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import type { ProcessRunResult, ProcessRunner } from '../types'
import {
    allocateLocalPort,
    deriveWdaMjpegStreamUrl,
    extractWdaServerUrl,
    probePhysicalIosTools,
    WdaRuntimeManager,
    type SpawnChildFn,
} from './wda-runtime'

const UDID = '00008112-001E40440A23C01E'

function ok(stdout = ''): ProcessRunResult {
    return { code: 0, signal: null, stdout, stderr: '', timedOut: false }
}

function fail(): ProcessRunResult {
    return { code: 1, signal: null, stdout: '', stderr: '', timedOut: false }
}

class FakeChildProcess extends EventEmitter {
    stdout = new EventEmitter()
    stderr = new EventEmitter()
    killed = false
    exitCode: number | null = null
    signalCode: NodeJS.Signals | null = null
    killCalls: Array<NodeJS.Signals | number | undefined> = []

    kill = vi.fn((signal?: NodeJS.Signals | number) => {
        this.killCalls.push(signal)
        this.killed = true
        this.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
        this.emit('exit', null, this.signalCode)
        this.emit('close', null, this.signalCode)
        return true
    })
}

function createFakeSpawn(onSpawn?: (cmd: string, args: readonly string[], proc: FakeChildProcess) => void): {
    spawnFn: SpawnChildFn
    spawned: Array<{ command: string; args: readonly string[]; proc: FakeChildProcess }>
} {
    const spawned: Array<{ command: string; args: readonly string[]; proc: FakeChildProcess }> = []
    const spawnFn: SpawnChildFn = (command, args) => {
        const proc = new FakeChildProcess()
        spawned.push({ command, args, proc })
        onSpawn?.(command, args, proc)
        return proc as unknown as ChildProcess
    }
    return { spawnFn, spawned }
}

describe('probePhysicalIosTools', () => {
    it('returns unavailable on non-macOS hosts', async () => {
        const runner = vi.fn<ProcessRunner>()
        const probe = await probePhysicalIosTools({ platform: 'linux', runner })
        expect(probe).toEqual({
            devicectlAvailable: false,
            iproxyAvailable: false,
            goIosAvailable: false,
            xcodebuildAvailable: false,
            wdaConfigured: false,
            wdaSource: 'none',
        })
        expect(runner).not.toHaveBeenCalled()
    })

    it('probes devicectl, iproxy, go-ios, xcodebuild, and WDA artifacts in priority order', async () => {
        const runner: ProcessRunner = async (opts) => {
            if (opts.program === 'xcrun' && opts.args[0] === 'devicectl') {
                return ok('devicectl 443.1')
            }
            if (opts.program === 'xcrun' && opts.args[0] === '--find') {
                return ok('/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild')
            }
            return fail()
        }

        const homeDir = '/Users/tester'
        const cachedProducts = '/Users/tester/.happy-next/wda/derived/Build/Products'
        const cachedProject =
            '/Users/tester/.happy-next/wda/WebDriverAgent/WebDriverAgent.xcodeproj'

        // Priority 1: HAPPY_WDA_XCTESTRUN
        const p1 = await probePhysicalIosTools({
            platform: 'darwin',
            homeDir,
            runner,
            env: {
                HAPPY_WDA_XCTESTRUN: '/custom/WDA.xctestrun',
                HAPPY_WDA_PROJECT: '/custom/WebDriverAgent.xcodeproj',
                HAPPY_WDA_BUNDLE_ID: 'com.custom.wda',
            },
            existsSync: (p) =>
                p === '/opt/homebrew/bin/iproxy' ||
                p === '/custom/WDA.xctestrun' ||
                p === '/custom/WebDriverAgent.xcodeproj' ||
                p === cachedProducts ||
                p === cachedProject,
            readdirSync: () => ['WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun'],
        })
        expect(p1).toMatchObject({
            devicectlAvailable: true,
            iproxyAvailable: true,
            iproxyPath: '/opt/homebrew/bin/iproxy',
            xcodebuildAvailable: true,
            wdaConfigured: true,
            wdaSource: 'env_xctestrun',
            wdaPath: '/custom/WDA.xctestrun',
        })

        // Priority 2: cached xctestrun
        const p2 = await probePhysicalIosTools({
            platform: 'darwin',
            homeDir,
            runner,
            env: {},
            existsSync: (p) => p === cachedProducts || p === cachedProject,
            readdirSync: () => ['WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun'],
        })
        expect(p2.wdaSource).toBe('cached_xctestrun')
        expect(p2.wdaPath).toBe(
            `${cachedProducts}/WebDriverAgentRunner_iphoneos18.2-arm64.xctestrun`
        )

        // Priority 3: HAPPY_WDA_PROJECT
        const p3 = await probePhysicalIosTools({
            platform: 'darwin',
            homeDir,
            runner,
            env: { HAPPY_WDA_PROJECT: '/src/WebDriverAgent.xcodeproj' },
            existsSync: (p) => p === '/src/WebDriverAgent.xcodeproj',
            readdirSync: () => [],
        })
        expect(p3.wdaSource).toBe('env_project')
        expect(p3.wdaPath).toBe('/src/WebDriverAgent.xcodeproj')

        // Priority 4: cached project
        const p4 = await probePhysicalIosTools({
            platform: 'darwin',
            homeDir,
            runner,
            env: {},
            existsSync: (p) => p === cachedProject,
            readdirSync: () => [],
        })
        expect(p4.wdaSource).toBe('cached_project')
        expect(p4.wdaPath).toBe(cachedProject)

        // Priority 5: HAPPY_WDA_BUNDLE_ID
        const p5 = await probePhysicalIosTools({
            platform: 'darwin',
            homeDir,
            runner,
            env: { HAPPY_WDA_BUNDLE_ID: 'com.facebook.WebDriverAgentRunner.xctrunner' },
            existsSync: () => false,
            readdirSync: () => [],
        })
        expect(p5.wdaSource).toBe('env_bundle_id')
        expect(p5.wdaBundleId).toBe('com.facebook.WebDriverAgentRunner.xctrunner')
    })
})

describe('extractWdaServerUrl & deriveWdaMjpegStreamUrl', () => {
    it('extracts the last ServerURLHere URL and normalizes trailing slashes', () => {
        expect(extractWdaServerUrl('')).toBeNull()
        expect(extractWdaServerUrl('Test Suite WebDriverAgentRunner started')).toBeNull()

        const single = '2026-12-17 WDA ServerURLHere->http://192.168.100.5:8100/<-ServerURLHere\n'
        expect(extractWdaServerUrl(single)).toBe('http://192.168.100.5:8100')

        const multiple = [
            'ServerURLHere->http://192.168.100.2:8100<-ServerURLHere',
            'restarting...',
            'ServerURLHere->https://ipad-pro.local:8100///<-ServerURLHere',
        ].join('\n')
        expect(extractWdaServerUrl(multiple)).toBe('https://ipad-pro.local:8100')

        const ipv6 = 'ServerURLHere->http://[2001:db8::5]:8100/<-ServerURLHere'
        expect(extractWdaServerUrl(ipv6)).toBe('http://[2001:db8::5]:8100')
    })

    it('derives the MJPEG stream URL for IPv4, IPv6, and hostnames', () => {
        expect(deriveWdaMjpegStreamUrl('http://192.168.100.5:8100')).toBe(
            'http://192.168.100.5:9100/stream.mjpeg'
        )
        expect(deriveWdaMjpegStreamUrl('http://192.168.100.5:8100', 9200)).toBe(
            'http://192.168.100.5:9200/stream.mjpeg'
        )
        expect(deriveWdaMjpegStreamUrl('http://[2001:db8::5]:8100')).toBe(
            'http://[2001:db8::5]:9100/stream.mjpeg'
        )
        expect(deriveWdaMjpegStreamUrl('https://ipad-pro.local:8100/')).toBe(
            'http://ipad-pro.local:9100/stream.mjpeg'
        )
    })
})

describe('allocateLocalPort', () => {
    it('allocates a valid ephemeral TCP port', async () => {
        const port = await allocateLocalPort()
        expect(port).toBeGreaterThan(0)
        expect(port).toBeLessThan(65536)
    })
})

describe('WdaRuntimeManager', () => {
    const baseRunner: ProcessRunner = async (opts) => {
        if (opts.program === 'xcrun' && opts.args[0] === 'devicectl') {
            return ok('devicectl 443.1')
        }
        if (opts.program === 'xcrun' && opts.args[0] === '--find') {
            return ok('/usr/bin/xcodebuild')
        }
        return fail()
    }

    it('reuses an already-running WDA via /status without launching xcodebuild', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 18100
        const fetchFn = vi.fn(async () =>
            new Response(JSON.stringify({ value: { ready: true, state: 'success' } }), {
                status: 200,
            })
        ) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: {},
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            delayFn: async () => {},
        })

        const handle = await manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        expect(handle).toEqual({
            udid: UDID,
            localWdaPort: 18100,
            localMjpegPort: 18101,
            wdaBaseUrl: 'http://127.0.0.1:18100',
            streamUrl: 'http://127.0.0.1:18101/stream.mjpeg',
            wdaSource: 'running',
            reusedExistingWda: true,
        })

        // Only 2 iproxy processes spawned with explicit -s 127.0.0.1 bind; zero xcodebuild/go-ios WDA runners
        expect(spawned).toHaveLength(2)
        expect(spawned[0]).toMatchObject({
            command: '/opt/homebrew/bin/iproxy',
            args: ['-s', '127.0.0.1', '-u', UDID, '18100:8100'],
        })
        expect(spawned[1]).toMatchObject({
            command: '/opt/homebrew/bin/iproxy',
            args: ['-s', '127.0.0.1', '-u', UDID, '18101:9100'],
        })

        await manager.stopForDevice(UDID)
        expect(spawned[0].proc.kill).toHaveBeenCalledWith('SIGTERM')
        expect(spawned[1].proc.kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('launches xcodebuild test-without-building when xctestrun is configured and cleans up on dispose', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 19100
        let statusChecks = 0
        const fetchFn = vi.fn(async () => {
            statusChecks += 1
            if (statusChecks <= 2) {
                throw new Error('ECONNREFUSED')
            }
            return new Response(JSON.stringify({ value: { ready: true } }), { status: 200 })
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_XCTESTRUN: '/wda/Runner.xctestrun' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/Runner.xctestrun',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        const handle = await manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        expect(handle.reusedExistingWda).toBe(false)
        expect(handle.wdaSource).toBe('env_xctestrun')

        expect(spawned).toHaveLength(3)
        expect(spawned[2].command).toBe('xcodebuild')
        expect(spawned[2].args).toEqual([
            'test-without-building',
            '-xctestrun',
            '/wda/Runner.xctestrun',
            '-destination',
            `id=${UDID}`,
        ])

        await manager.dispose()
        expect(spawned[0].proc.kill).toHaveBeenCalled()
        expect(spawned[1].proc.kill).toHaveBeenCalled()
        expect(spawned[2].proc.kill).toHaveBeenCalled()
    })

    it('falls back to go-ios forward and go-ios runwda when iproxy is absent and bundle ID is set', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 20100
        let checks = 0
        const fetchFn = vi.fn(async () => {
            checks += 1
            if (checks === 1) {
                throw new Error('ECONNREFUSED')
            }
            return new Response(JSON.stringify({ value: { ready: true } }), { status: 200 })
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_BUNDLE_ID: 'com.facebook.WebDriverAgentRunner.xctrunner' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/go-ios',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        const handle = await manager.startForDevice({ udid: UDID })
        expect(handle.wdaSource).toBe('env_bundle_id')
        expect(spawned[0].command).toBe('/opt/homebrew/bin/go-ios')
        expect(spawned[0].args).toEqual(['forward', '--udid', UDID, '20100', '8100'])
        expect(spawned[1].args).toEqual(['forward', '--udid', UDID, '20101', '9100'])
        expect(spawned[2].command).toBe('/opt/homebrew/bin/go-ios')
        expect(spawned[2].args).toContain('runwda')
        await manager.dispose()
    })

    it('throws an actionable error and cleans up forwarders when WDA is not configured', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 21100
        const fetchFn = vi.fn(async () => {
            throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: {},
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            delayFn: async () => {},
        })

        await expect(
            manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        ).rejects.toThrow(/WebDriverAgent.*happy emulator setup-wda.*Developer Mode/i)

        // Forwarders spawned before the error must have been cleanly terminated
        expect(spawned).toHaveLength(2)
        expect(spawned[0].proc.kill).toHaveBeenCalled()
        expect(spawned[1].proc.kill).toHaveBeenCalled()
    })

    it('surfaces Developer Mode guidance when device reports developerModeEnabled: false', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 22100
        const fetchFn = vi.fn(async () => {
            throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_XCTESTRUN: '/wda/Runner.xctestrun' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/Runner.xctestrun',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            delayFn: async () => {},
        })

        await expect(
            manager.startForDevice({ udid: UDID, developerModeEnabled: false })
        ).rejects.toThrow(/Developer Mode/i)
        expect(spawned[0].proc.kill).toHaveBeenCalled()
        expect(spawned[1].proc.kill).toHaveBeenCalled()
    })

    it('falls back to direct LAN ServerURLHere and terminates unneeded iproxy processes when USB loopback fails', async () => {
        const { spawnFn, spawned } = createFakeSpawn((cmd, _args, proc) => {
            if (cmd === 'xcodebuild') {
                queueMicrotask(() => {
                    proc.stdout.emit(
                        'data',
                        Buffer.from('ServerURLHere->http://192.168.100.5:8100/<-ServerURLHere\n')
                    )
                })
            }
        })
        let nextPort = 23100
        const probedUrls: string[] = []
        const fetchFn = vi.fn(async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            probedUrls.push(url)
            if (url.startsWith('http://127.0.0.1:')) {
                throw new Error('ECONNRESET')
            }
            if (url === 'http://192.168.100.5:8100/status') {
                return new Response(JSON.stringify({ value: { ready: true, state: 'success' } }), {
                    status: 200,
                })
            }
            throw new Error(`Unexpected URL: ${url}`)
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_XCTESTRUN: '/wda/Runner.xctestrun' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/Runner.xctestrun',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        const handle = await manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        expect(handle).toEqual({
            udid: UDID,
            localWdaPort: 0,
            localMjpegPort: 0,
            wdaBaseUrl: 'http://192.168.100.5:8100',
            streamUrl: 'http://192.168.100.5:9100/stream.mjpeg',
            wdaSource: 'env_xctestrun',
            reusedExistingWda: false,
        })

        expect(spawned).toHaveLength(3)
        expect(spawned[0].args).toEqual(['-s', '127.0.0.1', '-u', UDID, '23100:8100'])
        expect(spawned[1].args).toEqual(['-s', '127.0.0.1', '-u', UDID, '23101:9100'])
        // Both unneeded iproxy processes must be terminated immediately upon LAN fallback
        expect(spawned[0].proc.kill).toHaveBeenCalledWith('SIGTERM')
        expect(spawned[1].proc.kill).toHaveBeenCalledWith('SIGTERM')
        expect(spawned[2].proc.kill).not.toHaveBeenCalled()
        expect(probedUrls).toContain('http://127.0.0.1:23100/status')
        expect(probedUrls).toContain('http://192.168.100.5:8100/status')

        await manager.stopForDevice(UDID)
        expect(spawned[2].proc.kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('launches xcodebuild directly via ServerURLHere without iproxy when xcodebuild and WDA are configured', async () => {
        const { spawnFn, spawned } = createFakeSpawn((cmd, _args, proc) => {
            if (cmd === 'xcodebuild') {
                queueMicrotask(() => {
                    proc.stdout.emit(
                        'data',
                        Buffer.from('ServerURLHere->http://192.168.100.9:8100<-ServerURLHere\n')
                    )
                })
            }
        })
        const allocatePort = vi.fn(async () => 24100)
        const fetchFn = vi.fn(async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
            if (url === 'http://192.168.100.9:8100/status') {
                return new Response(JSON.stringify({ value: { ready: true } }), { status: 200 })
            }
            throw new Error(`Unexpected URL: ${url}`)
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_XCTESTRUN: '/wda/Runner.xctestrun' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort,
            existsSync: (p) => p === '/wda/Runner.xctestrun',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        const handle = await manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        expect(handle).toEqual({
            udid: UDID,
            localWdaPort: 0,
            localMjpegPort: 0,
            wdaBaseUrl: 'http://192.168.100.9:8100',
            streamUrl: 'http://192.168.100.9:9100/stream.mjpeg',
            wdaSource: 'env_xctestrun',
            reusedExistingWda: false,
        })
        expect(allocatePort).not.toHaveBeenCalled()
        expect(spawned).toHaveLength(1)
        expect(spawned[0].command).toBe('xcodebuild')

        await manager.dispose()
        expect(spawned[0].proc.kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('throws when neither port forwarder nor xcodebuild+WDA direct launch is available', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: {},
            runner: baseRunner,
            spawnFn,
            existsSync: () => false,
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            delayFn: async () => {},
        })

        await expect(
            manager.startForDevice({ udid: UDID, developerModeEnabled: true })
        ).rejects.toThrow(/iproxy.*go-ios/i)
        expect(spawned).toHaveLength(0)
    })

    it('detects exited WDA process via isDeviceRuntimeHealthy and deduplicates concurrent restartForDevice calls', async () => {
        const { spawnFn, spawned } = createFakeSpawn()
        let nextPort = 25100
        let xcodebuildCount = 0
        const statusCalls: string[] = []
        const fetchFn = vi.fn(async (input: string | URL | Request) => {
            const url =
                typeof input === 'string'
                    ? input
                    : input instanceof URL
                      ? input.toString()
                      : input.url
            statusCalls.push(url)
            const currentXcodebuild = spawned.filter((s) => s.command === 'xcodebuild').length
            if (currentXcodebuild === xcodebuildCount) {
                throw new Error('ECONNREFUSED')
            }
            return new Response(JSON.stringify({ value: { ready: true, state: 'success' } }), {
                status: 200,
            })
        }) as unknown as typeof fetch

        const manager = new WdaRuntimeManager({
            platform: 'darwin',
            env: { HAPPY_WDA_XCTESTRUN: '/wda/Runner.xctestrun' },
            runner: baseRunner,
            spawnFn,
            fetchFn,
            allocatePort: async () => nextPort++,
            existsSync: (p) => p === '/opt/homebrew/bin/iproxy' || p === '/wda/Runner.xctestrun',
            readdirSync: () => [],
            initialProbeDelayMs: 0,
            pollIntervalMs: 1,
            delayFn: async () => {},
        })

        expect(await manager.isDeviceRuntimeHealthy(UDID)).toBe(false)

        const firstHandle = await manager.startForDevice({
            udid: UDID,
            developerModeEnabled: true,
        })
        expect(firstHandle.localWdaPort).toBe(25100)
        expect(await manager.isDeviceRuntimeHealthy(UDID)).toBe(true)

        // Simulate xcodebuild killed by CoreMediaIO USB descriptor switch (exitCode 65)
        const firstXcodebuild = spawned.find((s) => s.command === 'xcodebuild')!
        const statusCallsBeforeExit = statusCalls.length
        firstXcodebuild.proc.exitCode = 65
        firstXcodebuild.proc.emit('exit', 65, null)

        // Must short-circuit to false immediately without probing /status
        expect(await manager.isDeviceRuntimeHealthy(UDID)).toBe(false)
        expect(statusCalls.length).toBe(statusCallsBeforeExit)

        // Concurrent restartForDevice calls for the same udid must share one in-flight restart
        xcodebuildCount = 1
        const [r1, r2] = await Promise.all([
            manager.restartForDevice({ udid: UDID, developerModeEnabled: true }),
            manager.restartForDevice({ udid: UDID, developerModeEnabled: true }),
        ])
        expect(r1).toEqual(r2)
        expect(r1.localWdaPort).toBe(25102)
        expect(spawned.filter((s) => s.command === 'xcodebuild')).toHaveLength(2)
        expect(await manager.isDeviceRuntimeHealthy(UDID)).toBe(true)

        await manager.dispose()
    })
})
