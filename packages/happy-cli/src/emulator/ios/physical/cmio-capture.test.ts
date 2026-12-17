import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { IosEmulatorError } from '../errors'
import { IOS_STREAM_QUALITY_PRESETS, type ProcessRunOptions, type ProcessRunner } from '../types'
import {
    buildCmioCaptureArgs,
    buildCmioSwiftcArgs,
    CMIO_HELPER_SOURCE_SHA256,
    CMIO_HELPER_SWIFT_SOURCE,
    computeCmioScaledDimensions,
    computeCmioSourceHash,
    ensureCmioCaptureBinary,
    IosCmioH264Stream,
    listCmioIosDevices,
    matchCmioIosDevice,
    parseCmioDeviceListJson,
    parseCmioReadyLine,
    parseH264SpsDimensions,
    probeCmioCaptureAvailability,
    resolveCmioBinaryPaths,
    type CmioCaptureDevice,
    type FfmpegH264Frame,
} from './cmio-capture'

interface FakeHelperChild extends EventEmitter {
    stdin: PassThrough
    stdout: PassThrough
    stderr: PassThrough
    killed: boolean
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: ReturnType<typeof vi.fn>
}

function createFakeHelperChild(options: { autoExitOnKill?: boolean } = {}): FakeHelperChild {
    const autoExitOnKill = options.autoExitOnKill ?? true
    const child = new EventEmitter() as FakeHelperChild
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.killed = false
    child.exitCode = null
    child.signalCode = null
    child.kill = vi.fn((signal?: NodeJS.Signals | number) => {
        child.killed = true
        if (autoExitOnKill) {
            child.signalCode = typeof signal === 'string' ? signal : 'SIGTERM'
            child.emit('exit', null, child.signalCode)
        }
        return true
    })
    return child
}

/**
 * Encodes a real H.264 Baseline Profile SPS NAL unit (Annex-B) with exact crop dimensions.
 */
function buildBaselineSpsAnnexB(width: number, height: number): Buffer {
    const bits: number[] = []
    const pushBits = (val: number, count: number): void => {
        for (let i = count - 1; i >= 0; i -= 1) {
            bits.push((val >>> i) & 1)
        }
    }
    const pushUE = (val: number): void => {
        const codeNum = val + 1
        const bitLen = Math.floor(Math.log2(codeNum)) + 1
        const leadingZeros = bitLen - 1
        for (let i = 0; i < leadingZeros; i += 1) {
            bits.push(0)
        }
        pushBits(codeNum, bitLen)
    }

    const mbWidth = Math.ceil(width / 16)
    const mbHeight = Math.ceil(height / 16)
    const cropRight = Math.floor((mbWidth * 16 - width) / 2)
    const cropBottom = Math.floor((mbHeight * 16 - height) / 2)
    const hasCrop = cropRight > 0 || cropBottom > 0

    pushBits(66, 8) // profile_idc (Baseline)
    pushBits(0xc0, 8) // constraint flags
    pushBits(31, 8) // level_idc
    pushUE(0) // seq_parameter_set_id
    pushUE(0) // log2_max_frame_num_minus4
    pushUE(0) // pic_order_cnt_type
    pushUE(0) // log2_max_pic_order_cnt_lsb_minus4
    pushUE(1) // max_num_ref_frames
    pushBits(0, 1) // gaps_in_frame_num_value_allowed_flag
    pushUE(mbWidth - 1)
    pushUE(mbHeight - 1)
    pushBits(1, 1) // frame_mbs_only_flag
    pushBits(1, 1) // direct_8x8_inference_flag
    pushBits(hasCrop ? 1 : 0, 1) // frame_cropping_flag
    if (hasCrop) {
        pushUE(0) // left
        pushUE(cropRight) // right
        pushUE(0) // top
        pushUE(cropBottom) // bottom
    }
    pushBits(0, 1) // vui_parameters_present_flag
    pushBits(1, 1) // rbsp_stop_one_bit
    while (bits.length % 8 !== 0) {
        bits.push(0)
    }

    const rbspBytes: number[] = []
    for (let i = 0; i < bits.length; i += 8) {
        let b = 0
        for (let j = 0; j < 8; j += 1) {
            b = (b << 1) | bits[i + j]
        }
        rbspBytes.push(b)
    }

    // Insert emulation prevention bytes (0x03) after any 00 00 followed by 00/01/02/03.
    const ebsp: number[] = [0x67] // NAL header (SPS type 7)
    let zeroCount = 0
    for (const byte of rbspBytes) {
        if (zeroCount === 2 && byte <= 0x03) {
            ebsp.push(0x03)
            zeroCount = 0
        }
        ebsp.push(byte)
        zeroCount = byte === 0x00 ? zeroCount + 1 : 0
    }

    return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x01]), Buffer.from(ebsp)])
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i += 1) {
        await Promise.resolve()
    }
}

describe('matchCmioIosDevice', () => {
    const iphoneA: CmioCaptureDevice = {
        uniqueID: '96CA6642-F3B9-4660-8882-8BFC64285E30',
        name: '韦一的iPhone',
        modelID: 'iOS Device',
        hasMuxed: true,
        hasVideo: false,
    }
    const iphoneB: CmioCaptureDevice = {
        uniqueID: '00008130-001A2B3C4D5E6F70',
        name: 'Test iPad Pro',
        modelID: 'iOS Device',
        hasMuxed: true,
        hasVideo: false,
    }

    it('matches exact uniqueID ignoring case and hyphens against udid', () => {
        const matched = matchCmioIosDevice([iphoneA, iphoneB], {
            udid: '00008130001a2b3c4d5e6f70',
            name: 'Wrong Name',
        })
        expect(matched).toEqual(iphoneB)
    })

    it('matches exact uniqueID against coreDeviceId UUID', () => {
        const matched = matchCmioIosDevice([iphoneA, iphoneB], {
            udid: '00008130-FFFFFFFFFFFFFFFF',
            coreDeviceId: '96ca6642-f3b9-4660-8882-8bfc64285e30',
            name: 'Other',
        })
        expect(matched).toEqual(iphoneA)
    })

    it('falls back to localizedName match ignoring case and outer whitespace', () => {
        const matched = matchCmioIosDevice([iphoneA, iphoneB], {
            udid: '00008130-UNKNOWN-HW-UDID',
            name: '  韦一的iphone  ',
        })
        expect(matched).toEqual(iphoneA)
    })

    it('falls back to the unique iOS Device when no target name is provided and only one iOS Device is connected', () => {
        const otherMuxed: CmioCaptureDevice = {
            uniqueID: 'CAPTURE-CARD-1',
            name: 'HDMI Dongle',
            modelID: 'Virtual Capture',
            hasMuxed: true,
            hasVideo: false,
        }
        const matched = matchCmioIosDevice([otherMuxed, iphoneA], {
            udid: '00008130-000123456789001E',
        })
        expect(matched).toEqual(iphoneA)
    })

    it('refuses single-device fallback when an explicit target name does not match (prevents cross-device capture)', () => {
        const matched = matchCmioIosDevice([iphoneA], {
            udid: '00008112-001E40440A23C01E',
            name: '韦一的iPad',
        })
        expect(matched).toBeNull()
    })

    it('returns null when multiple iOS Devices exist and neither uniqueID nor name matches', () => {
        const matched = matchCmioIosDevice([iphoneA, iphoneB], {
            udid: '00008130-UNMATCHED',
            name: 'Unmatched Phone',
        })
        expect(matched).toBeNull()
    })

    it('returns null when multiple devices share the same localizedName and uniqueID does not match', () => {
        const dup1: CmioCaptureDevice = {
            uniqueID: 'UUID-1',
            name: 'iPhone',
            modelID: 'iOS Device',
            hasMuxed: true,
            hasVideo: false,
        }
        const dup2: CmioCaptureDevice = {
            uniqueID: 'UUID-2',
            name: 'iPhone',
            modelID: 'iOS Device',
            hasMuxed: true,
            hasVideo: false,
        }
        const matched = matchCmioIosDevice([dup1, dup2], {
            udid: '00008130-OTHER',
            name: 'iPhone',
        })
        expect(matched).toBeNull()
    })

    it('returns null when device list is empty', () => {
        expect(matchCmioIosDevice([], { udid: '00008130-1234', name: 'iPhone' })).toBeNull()
    })
})

describe('ensureCmioCaptureBinary', () => {
    it('throws emulator_not_macos on non-macOS platforms', async () => {
        const runner = vi.fn()
        await expect(
            ensureCmioCaptureBinary({
                platform: 'linux',
                runner,
            })
        ).rejects.toMatchObject({
            name: 'IosEmulatorError',
            code: 'emulator_not_macos',
        })
        expect(runner).not.toHaveBeenCalled()
    })

    it('reuses cached binary immediately when binary and matching sha256 exist', async () => {
        const homeDir = '/Users/tester'
        const paths = resolveCmioBinaryPaths({ homeDir })
        const files = new Map<string, string>([
            [paths.binaryPath, '<mach-o-binary>'],
            [paths.hashPath, `${CMIO_HELPER_SOURCE_SHA256}\n`],
        ])
        const runner = vi.fn()
        const writeFileSync = vi.fn()

        const bin = await ensureCmioCaptureBinary({
            platform: 'darwin',
            homeDir,
            existsSync: (p) => files.has(p),
            readFileSync: (p) => files.get(p) ?? '',
            writeFileSync,
            mkdirSync: vi.fn(),
            runner,
        })

        expect(bin).toBe(paths.binaryPath)
        expect(runner).not.toHaveBeenCalled()
        expect(writeFileSync).not.toHaveBeenCalled()
    })

    it('compiles with swiftc when binary is absent and writes sha256 cache file', async () => {
        const homeDir = '/Users/tester'
        const paths = resolveCmioBinaryPaths({ homeDir })
        const files = new Map<string, string>()
        const calls: ProcessRunOptions[] = []
        const mkdirSync = vi.fn()

        const runner: ProcessRunner = async (opts) => {
            calls.push(opts)
            files.set(paths.binaryPath, '<compiled>')
            return { code: 0, signal: null, stdout: '', stderr: '', timedOut: false }
        }

        const bin = await ensureCmioCaptureBinary({
            platform: 'darwin',
            homeDir,
            existsSync: (p) => files.has(p),
            readFileSync: (p) => files.get(p) ?? '',
            writeFileSync: (p, data) => {
                files.set(p, data)
            },
            mkdirSync,
            runner,
        })

        expect(bin).toBe(paths.binaryPath)
        expect(mkdirSync).toHaveBeenCalledWith(paths.binDir, { recursive: true })
        expect(calls).toHaveLength(1)
        expect(calls[0].program).toBe('swiftc')
        expect(calls[0].args).toEqual(buildCmioSwiftcArgs(paths.sourcePath, paths.binaryPath))
        expect(calls[0].args).toContain('-O')
        expect(calls[0].args).toContain('-swift-version')
        expect(calls[0].args).toContain('5')
        expect(calls[0].args).toContain('CoreMediaIO')
        expect(calls[0].args).toContain('VideoToolbox')
        expect(files.get(paths.sourcePath)).toBe(CMIO_HELPER_SWIFT_SOURCE)
        expect(files.get(paths.hashPath)?.trim()).toBe(CMIO_HELPER_SOURCE_SHA256)
    })

    it('recompiles when stored sha256 differs from current source hash', async () => {
        const homeDir = '/Users/tester'
        const paths = resolveCmioBinaryPaths({ homeDir })
        const customSource = 'import Foundation\nprint("v2")\n'
        const expectedHash = computeCmioSourceHash(customSource)
        const files = new Map<string, string>([
            [paths.binaryPath, '<old-binary>'],
            [paths.hashPath, 'deadbeef00000000000000000000000000000000000000000000000000000000\n'],
        ])
        const runner = vi.fn<ProcessRunner>(async () => ({
            code: 0,
            signal: null,
            stdout: '',
            stderr: '',
            timedOut: false,
        }))

        const bin = await ensureCmioCaptureBinary({
            platform: 'darwin',
            homeDir,
            source: customSource,
            existsSync: (p) => files.has(p),
            readFileSync: (p) => files.get(p) ?? '',
            writeFileSync: (p, data) => {
                files.set(p, data)
            },
            mkdirSync: vi.fn(),
            runner,
        })

        expect(bin).toBe(paths.binaryPath)
        expect(runner).toHaveBeenCalledTimes(1)
        expect(files.get(paths.hashPath)?.trim()).toBe(expectedHash)
    })

    it('throws emulator_helper_failed when swiftc exits non-zero', async () => {
        const files = new Map<string, string>()
        const runner: ProcessRunner = async () => ({
            code: 1,
            signal: null,
            stdout: '',
            stderr: 'error: cannot find type Foo in scope',
            timedOut: false,
        })

        await expect(
            ensureCmioCaptureBinary({
                platform: 'darwin',
                homeDir: '/Users/tester',
                existsSync: (p) => files.has(p),
                readFileSync: (p) => files.get(p) ?? '',
                writeFileSync: (p, data) => {
                    files.set(p, data)
                },
                mkdirSync: vi.fn(),
                runner,
            })
        ).rejects.toThrow(IosEmulatorError)
    })
})

describe('probeCmioCaptureAvailability', () => {
    it('returns unavailable on non-macOS without spawning', async () => {
        const runner = vi.fn()
        const probe = await probeCmioCaptureAvailability({
            platform: 'linux',
            runner,
        })
        expect(probe.available).toBe(false)
        expect(probe.binaryCached).toBe(false)
        expect(probe.swiftcAvailable).toBe(false)
        expect(runner).not.toHaveBeenCalled()
    })

    it('returns available immediately when cached binary hash matches', async () => {
        const homeDir = '/Users/tester'
        const paths = resolveCmioBinaryPaths({ homeDir })
        const files = new Map<string, string>([
            [paths.binaryPath, '<bin>'],
            [paths.hashPath, CMIO_HELPER_SOURCE_SHA256],
        ])
        const runner = vi.fn()

        const probe = await probeCmioCaptureAvailability({
            platform: 'darwin',
            homeDir,
            existsSync: (p) => files.has(p),
            readFileSync: (p) => files.get(p) ?? '',
            runner,
        })

        expect(probe).toEqual({
            available: true,
            binaryCached: true,
            binaryPath: paths.binaryPath,
            swiftcAvailable: false,
        })
        expect(runner).not.toHaveBeenCalled()
    })

    it('probes swiftc when binary is not cached', async () => {
        const runner: ProcessRunner = async ({ program, args }) => {
            expect(args).toEqual(['--version'])
            if (program === '/usr/bin/swiftc') {
                return {
                    code: 0,
                    signal: null,
                    stdout: 'Apple Swift version 6.4.2',
                    stderr: '',
                    timedOut: false,
                }
            }
            return { code: 1, signal: null, stdout: '', stderr: 'not found', timedOut: false }
        }

        const probe = await probeCmioCaptureAvailability({
            platform: 'darwin',
            homeDir: '/Users/tester',
            env: {},
            existsSync: () => false,
            runner,
        })

        expect(probe.available).toBe(true)
        expect(probe.binaryCached).toBe(false)
        expect(probe.swiftcAvailable).toBe(true)
        expect(probe.swiftcPath).toBe('/usr/bin/swiftc')
    })
})

describe('listCmioIosDevices & parsers', () => {
    it('returns empty array on non-macOS hosts', async () => {
        const devices = await listCmioIosDevices({ platform: 'linux' })
        expect(devices).toEqual([])
    })

    it('runs --list on the cached helper binary and parses CoreMediaIO JSON', async () => {
        const homeDir = '/Users/tester'
        const paths = resolveCmioBinaryPaths({ homeDir })
        const files = new Map<string, string>([
            [paths.binaryPath, '<bin>'],
            [paths.hashPath, CMIO_HELPER_SOURCE_SHA256],
        ])
        const runner = vi.fn<ProcessRunner>(async (opts) => {
            expect(opts.program).toBe(paths.binaryPath)
            expect(opts.args).toEqual(['--list'])
            return {
                code: 0,
                signal: null,
                stdout: JSON.stringify([
                    {
                        uniqueID: '96CA6642-F3B9-4660-8882-8BFC64285E30',
                        name: '韦一的iPhone',
                        modelID: 'iOS Device',
                        hasMuxed: true,
                        hasVideo: false,
                    },
                ]),
                stderr: '',
                timedOut: false,
            }
        })

        const devices = await listCmioIosDevices({
            platform: 'darwin',
            homeDir,
            existsSync: (p) => files.has(p),
            readFileSync: (p) => files.get(p) ?? '',
            runner,
        })

        expect(devices).toEqual([
            {
                uniqueID: '96CA6642-F3B9-4660-8882-8BFC64285E30',
                name: '韦一的iPhone',
                modelID: 'iOS Device',
                hasMuxed: true,
                hasVideo: false,
            },
        ])
    })

    it('rejects malformed JSON in parseCmioDeviceListJson', () => {
        expect(() => parseCmioDeviceListJson('{broken')).toThrow(IosEmulatorError)
        expect(() => parseCmioDeviceListJson('{}')).toThrow(IosEmulatorError)
    })

    it('parses CMIO_READY lines, SPS dimensions, and non-upscaling dimensions', () => {
        expect(parseCmioReadyLine('CMIO_READY width=500 height=1080')).toEqual({
            width: 500,
            height: 1080,
        })
        expect(parseCmioReadyLine('unrelated log line')).toBeNull()

        const sps = buildBaselineSpsAnnexB(500, 1080)
        expect(parseH264SpsDimensions(sps)).toEqual({ width: 500, height: 1080 })

        // Does not upscale when source fits inside maxSize
        expect(computeCmioScaledDimensions(390, 844, 1080)).toEqual({ width: 390, height: 844 })
        // Downscales proportionally to even dimensions when exceeding maxSize
        expect(computeCmioScaledDimensions(1179, 2556, 1080)).toEqual({ width: 498, height: 1080 })
        // Native preset (maxSize <= 0): preserves source dimensions truncated to even values
        expect(computeCmioScaledDimensions(1179, 2556, 0)).toEqual({ width: 1178, height: 2556 })
        expect(computeCmioScaledDimensions(1290, 2796, 0)).toEqual({ width: 1290, height: 2796 })
        expect(computeCmioScaledDimensions(1179, 2557, -1)).toEqual({ width: 1178, height: 2556 })

        expect(
            buildCmioCaptureArgs(
                { uniqueID: 'DEV-1', name: 'iPhone 16 Pro' },
                IOS_STREAM_QUALITY_PRESETS.native
            )
        ).toEqual([
            '--device',
            'DEV-1',
            '--name',
            'iPhone 16 Pro',
            '--max-size',
            '0',
            '--fps',
            '60',
            '--bitrate',
            '8000000',
        ])
    })

    it('embeds required CoreMediaIO, VideoToolbox, and stdin QUALITY hot-switch logic in Swift source', () => {
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('kCMIOHardwarePropertyAllowScreenCaptureDevices')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('AVCaptureDevice.DiscoverySession')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('VTCompressionSessionCreate')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('VTPixelTransferSessionCreate')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('kVTProfileLevel_H264_Baseline_AutoLevel')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('CMIO_READY width=')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('func updateQuality(')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('needsEncoderReconfigure')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('command == "QUALITY"')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('STDIN_FILENO')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('DispatchQueue.global(qos: .utility).async')
        // Native preset support: maxSize <= 0 skips downscaling and CLI/stdin accept maxSize >= 0
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('if maxSize <= 0')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('maxSize <= 0 ? 0 : max(2, maxSize)')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('let v = Int(args[i + 1]), v >= 0')
        expect(CMIO_HELPER_SWIFT_SOURCE).toContain('maxSize >= 0, fps >= 1, bitrate >= 100_000')
    })
})

describe('IosCmioH264Stream', () => {
    const sampleDevice: CmioCaptureDevice = {
        uniqueID: '96CA6642-F3B9-4660-8882-8BFC64285E30',
        name: '韦一的iPhone',
        modelID: 'iOS Device',
        hasMuxed: true,
        hasVideo: false,
    }

    it('streams SPS/PPS config, IDR keyframe, P-frames, and orientation meta updates', async () => {
        vi.useFakeTimers()
        try {
            const spawned: Array<{ cmd: string; args: readonly string[]; child: FakeHelperChild }> = []
            const metas: Array<{ width: number; height: number }> = []
            const frames: FfmpegH264Frame[] = []
            const unavailables: string[] = []
            const errors: string[] = []

            const stream = new IosCmioH264Stream(
                { udid: '00008130-001122334455', name: '韦一的iPhone' },
                {
                    onMeta: (m) => metas.push(m),
                    onFrame: (f) => frames.push(f),
                    onUnavailable: (r) => unavailables.push(r),
                    onError: (e) => errors.push(e),
                },
                {
                    platform: 'darwin',
                    quality: 'standard',
                    idleFlushMs: 15,
                    firstFrameTimeoutMs: 5_000,
                    ensureBinary: async () => '/Users/tester/.happy-next/wda/bin/happy-ios-cmio-capture',
                    listDevices: async () => [sampleDevice],
                    spawnFn: (cmd: string, args: readonly string[], _opts: SpawnOptions) => {
                        const child = createFakeHelperChild()
                        spawned.push({ cmd, args, child })
                        return child as unknown as ChildProcess
                    },
                }
            )

            stream.start()
            await flushMicrotasks()

            expect(spawned).toHaveLength(1)
            expect(spawned[0].cmd).toBe('/Users/tester/.happy-next/wda/bin/happy-ios-cmio-capture')
            expect(spawned[0].args).toEqual(
                buildCmioCaptureArgs(sampleDevice, IOS_STREAM_QUALITY_PRESETS.standard)
            )
            expect(stream.getMatchedDevice()).toEqual(sampleDevice)

            const child = spawned[0].child
            child.stderr.write('CMIO_READY width=500 height=1080\n')
            expect(metas).toEqual([{ width: 500, height: 1080 }])

            // Feed Annex-B SPS + PPS + IDR + P-frame
            const sps = buildBaselineSpsAnnexB(500, 1080)
            const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80])
            const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21])
            const pFrame = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a, 0x22, 0x33])

            child.stdout.write(Buffer.concat([sps, pps, idr, pFrame]))
            // SPS+PPS (config) and IDR are emitted immediately; trailing P-frame flushes after idleFlushMs
            expect(frames).toHaveLength(2)
            expect(frames[0].config).toBe(true)
            expect(frames[0].keyFrame).toBe(false)
            expect(frames[1].config).toBe(false)
            expect(frames[1].keyFrame).toBe(true)
            expect(frames[1].data).toEqual(idr)

            // Same dimensions in SPS should not duplicate onMeta
            expect(metas).toEqual([{ width: 500, height: 1080 }])

            vi.advanceTimersByTime(20)
            expect(frames).toHaveLength(3)
            expect(frames[2].config).toBe(false)
            expect(frames[2].keyFrame).toBe(false)
            expect(frames[2].data).toEqual(pFrame)

            // Simulate orientation flip (portrait -> landscape)
            child.stderr.write('CMIO_READY width=1080 height=500\n')
            expect(metas).toEqual([
                { width: 500, height: 1080 },
                { width: 1080, height: 500 },
            ])

            expect(unavailables).toEqual([])
            expect(errors).toEqual([])
            stream.stop()
        } finally {
            vi.useRealTimers()
        }
    })

    it('emits onMeta parsed from SPS NAL when stderr does not send CMIO_READY', async () => {
        const metas: Array<{ width: number; height: number }> = []
        const frames: FfmpegH264Frame[] = []
        let child!: FakeHelperChild

        const stream = new IosCmioH264Stream(
            { udid: sampleDevice.uniqueID },
            {
                onMeta: (m) => metas.push(m),
                onFrame: (f) => frames.push(f),
                onUnavailable: () => {},
                onError: () => {},
            },
            {
                platform: 'darwin',
                idleFlushMs: 0,
                firstFrameTimeoutMs: 0,
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [sampleDevice],
                spawnFn: () => {
                    child = createFakeHelperChild()
                    return child as unknown as ChildProcess
                },
            }
        )

        stream.start()
        await flushMicrotasks()

        const sps = buildBaselineSpsAnnexB(640, 360)
        const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80])
        const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21])
        child.stdout.write(Buffer.concat([sps, pps, idr]))

        expect(metas).toEqual([{ width: 640, height: 360 }])
        expect(frames).toHaveLength(1)
        expect(frames[0].config).toBe(true)
        stream.stop()
    })

    it('calls onUnavailable when no matching USB CoreMediaIO device is found', async () => {
        const spawnFn = vi.fn()
        const unavailables: string[] = []

        const stream = new IosCmioH264Stream(
            { udid: '00008130-NOT-CONNECTED', name: 'Missing Phone' },
            {
                onMeta: () => {},
                onFrame: () => {},
                onUnavailable: (reason) => unavailables.push(reason),
                onError: () => {},
            },
            {
                platform: 'darwin',
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [],
                spawnFn,
            }
        )

        stream.start()
        await flushMicrotasks()

        expect(spawnFn).not.toHaveBeenCalled()
        expect(unavailables).toHaveLength(1)
        expect(unavailables[0]).toContain('No matching USB CoreMediaIO iOS device')
    })

    it('calls onUnavailable immediately on non-macOS hosts', async () => {
        const ensureBinary = vi.fn()
        const unavailables: string[] = []

        const stream = new IosCmioH264Stream(
            { udid: '00008130-1234' },
            {
                onMeta: () => {},
                onFrame: () => {},
                onUnavailable: (reason) => unavailables.push(reason),
                onError: () => {},
            },
            {
                platform: 'linux',
                ensureBinary,
            }
        )

        stream.start()
        await flushMicrotasks()

        expect(ensureBinary).not.toHaveBeenCalled()
        expect(unavailables).toHaveLength(1)
        expect(unavailables[0]).toContain('macOS')
    })

    it('hot-switches quality in-place via stdin without killing or restarting once frames have been emitted', async () => {
        const spawned: Array<{
            args: readonly string[]
            options: SpawnOptions
            child: FakeHelperChild
            stdinText: string
        }> = []
        const metas: Array<{ width: number; height: number }> = []
        const frames: FfmpegH264Frame[] = []
        const errors: string[] = []
        const unavailables: string[] = []

        const stream = new IosCmioH264Stream(
            { udid: sampleDevice.uniqueID },
            {
                onMeta: (m) => metas.push(m),
                onFrame: (f) => frames.push(f),
                onUnavailable: (r) => unavailables.push(r),
                onError: (e) => errors.push(e),
            },
            {
                platform: 'darwin',
                quality: 'standard',
                firstFrameTimeoutMs: 0,
                idleFlushMs: 0,
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [sampleDevice],
                spawnFn: (_cmd, args, options) => {
                    const child = createFakeHelperChild()
                    const entry = { args, options, child, stdinText: '' }
                    child.stdin.on('data', (chunk: Buffer) => {
                        entry.stdinText += chunk.toString('utf8')
                    })
                    spawned.push(entry)
                    return child as unknown as ChildProcess
                },
            }
        )

        stream.start()
        await flushMicrotasks()

        expect(spawned).toHaveLength(1)
        expect(spawned[0].options.stdio).toEqual(['pipe', 'pipe', 'pipe'])

        const child = spawned[0].child
        child.stderr.write('CMIO_READY width=500 height=1080\n')
        const sps = buildBaselineSpsAnnexB(500, 1080)
        const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80])
        const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21])
        child.stdout.write(Buffer.concat([sps, pps, idr]))
        expect(frames.length).toBeGreaterThan(0)

        // Switching to hd60 writes QUALITY command to stdin in-place without killing or respawning
        const hd60 = stream.setQuality('hd60')
        expect(hd60).toEqual(IOS_STREAM_QUALITY_PRESETS.hd60)
        expect(child.kill).not.toHaveBeenCalled()
        expect(spawned).toHaveLength(1)
        expect(spawned[0].stdinText).toBe('QUALITY maxSize=1440 fps=60 bitrate=5000000\n')

        // Subsequent quality switch to native writes maxSize=0 to stdin in-place
        const native = stream.setQuality('native')
        expect(native).toEqual(IOS_STREAM_QUALITY_PRESETS.native)
        expect(child.kill).not.toHaveBeenCalled()
        expect(spawned).toHaveLength(1)
        expect(spawned[0].stdinText).toBe(
            'QUALITY maxSize=1440 fps=60 bitrate=5000000\n' +
                'QUALITY maxSize=0 fps=60 bitrate=8000000\n'
        )

        // Subsequent quality switch also writes to stdin in-place
        const smooth = stream.setQuality('smooth')
        expect(smooth).toEqual(IOS_STREAM_QUALITY_PRESETS.smooth)
        expect(child.kill).not.toHaveBeenCalled()
        expect(spawned).toHaveLength(1)
        expect(spawned[0].stdinText).toBe(
            'QUALITY maxSize=1440 fps=60 bitrate=5000000\n' +
                'QUALITY maxSize=0 fps=60 bitrate=8000000\n' +
                `QUALITY maxSize=${smooth.maxHeight} fps=${smooth.fps} bitrate=${smooth.bitRateBps}\n`
        )

        // Helper emits updated CMIO_READY dimensions on the same process
        child.stderr.write('CMIO_READY width=332 height=720\n')
        expect(metas).toEqual([
            { width: 500, height: 1080 },
            { width: 332, height: 720 },
        ])

        // EPIPE on stdin is safely ignored without crashing or notifying onError
        expect(() => {
            child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))
        }).not.toThrow()
        expect(errors).toEqual([])
        expect(unavailables).toEqual([])

        stream.stop()
        expect(child.kill).toHaveBeenCalledWith('SIGTERM')
    })

    it('waits for previous helper to exit before respawning when setQuality runs before first frame', async () => {
        const spawned: Array<{ args: readonly string[]; child: FakeHelperChild }> = []
        const frames: FfmpegH264Frame[] = []
        const errors: string[] = []
        const unavailables: string[] = []

        const stream = new IosCmioH264Stream(
            { udid: sampleDevice.uniqueID },
            {
                onMeta: () => {},
                onFrame: (f) => frames.push(f),
                onUnavailable: (r) => unavailables.push(r),
                onError: (e) => errors.push(e),
            },
            {
                platform: 'darwin',
                quality: 'standard',
                firstFrameTimeoutMs: 0,
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [sampleDevice],
                spawnFn: (_cmd, args) => {
                    const child = createFakeHelperChild({ autoExitOnKill: false })
                    spawned.push({ args, child })
                    return child as unknown as ChildProcess
                },
            }
        )

        stream.start()
        await flushMicrotasks()

        expect(spawned).toHaveLength(1)
        expect(spawned[0].args).toEqual([
            '--device',
            sampleDevice.uniqueID,
            '--name',
            sampleDevice.name,
            '--max-size',
            '1080',
            '--fps',
            '30',
            '--bitrate',
            '1800000',
        ])

        // No-op when preset unchanged
        stream.setQuality('standard')
        expect(spawned).toHaveLength(1)

        // Switching to hd60 before first frame sends SIGTERM and waits for exit before spawning #2
        const nextQuality = stream.setQuality('hd60')
        expect(nextQuality).toEqual(IOS_STREAM_QUALITY_PRESETS.hd60)
        expect(spawned[0].child.kill).toHaveBeenCalledWith('SIGTERM')
        expect(spawned).toHaveLength(1)

        // Once child #1 exits, child #2 is spawned with updated args (no concurrent overlap)
        spawned[0].child.signalCode = 'SIGTERM'
        spawned[0].child.emit('exit', null, 'SIGTERM')
        expect(spawned).toHaveLength(2)
        expect(spawned[1].args).toEqual([
            '--device',
            sampleDevice.uniqueID,
            '--name',
            sampleDevice.name,
            '--max-size',
            '1440',
            '--fps',
            '60',
            '--bitrate',
            '5000000',
        ])

        // Stale output from killed first child is ignored
        spawned[0].child.stdout.write(
            Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x01, 0x02, 0x03])
        )
        expect(frames).toHaveLength(0)

        // stop() terminates active child and prevents late callbacks
        stream.stop()
        expect(spawned[1].child.kill).toHaveBeenCalledWith('SIGTERM')

        spawned[1].child.stdout.write(
            Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x01, 0x02, 0x03])
        )
        expect(frames).toHaveLength(0)
        expect(errors).toEqual([])
        expect(unavailables).toEqual([])
    })

    it('triggers onUnavailable if helper exits before emitting frames and onError if it crashes mid-stream', async () => {
        const unavailables: string[] = []
        const errors: string[] = []
        let child1!: FakeHelperChild

        const earlyFailStream = new IosCmioH264Stream(
            { udid: sampleDevice.uniqueID },
            {
                onMeta: () => {},
                onFrame: () => {},
                onUnavailable: (r) => unavailables.push(r),
                onError: (e) => errors.push(e),
            },
            {
                platform: 'darwin',
                firstFrameTimeoutMs: 0,
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [sampleDevice],
                spawnFn: () => {
                    child1 = createFakeHelperChild()
                    return child1 as unknown as ChildProcess
                },
            }
        )

        earlyFailStream.start()
        await flushMicrotasks()
        child1.stderr.write('CMIO_ERROR device busy\n')
        child1.exitCode = 1
        child1.emit('exit', 1, null)

        expect(unavailables).toHaveLength(1)
        expect(unavailables[0]).toContain('device busy')
        expect(errors).toEqual([])

        // Mid-stream crash after emitting frames -> onError
        const midStreamUnavailables: string[] = []
        const midStreamErrors: string[] = []
        let child2!: FakeHelperChild

        const midStream = new IosCmioH264Stream(
            { udid: sampleDevice.uniqueID },
            {
                onMeta: () => {},
                onFrame: () => {},
                onUnavailable: (r) => midStreamUnavailables.push(r),
                onError: (e) => midStreamErrors.push(e),
            },
            {
                platform: 'darwin',
                firstFrameTimeoutMs: 0,
                idleFlushMs: 0,
                ensureBinary: async () => '/bin/helper',
                listDevices: async () => [sampleDevice],
                spawnFn: () => {
                    child2 = createFakeHelperChild()
                    return child2 as unknown as ChildProcess
                },
            }
        )

        midStream.start()
        await flushMicrotasks()
        const sps = buildBaselineSpsAnnexB(500, 1080)
        const pps = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x68, 0xce, 0x38, 0x80])
        const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21])
        child2.stdout.write(Buffer.concat([sps, pps, idr]))
        child2.stderr.write('CMIO_ERROR USB cable disconnected\n')
        child2.exitCode = 2
        child2.emit('exit', 2, null)

        expect(midStreamUnavailables).toEqual([])
        expect(midStreamErrors).toHaveLength(1)
        expect(midStreamErrors[0]).toContain('USB cable disconnected')
    })
})
