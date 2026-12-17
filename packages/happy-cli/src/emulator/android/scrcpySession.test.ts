import type { ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import type { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { AndroidCommandRunner } from './commandRunner'
import { encodeSetClipboard } from './scrcpyProtocol'
import { ScrcpyStreamSession } from './scrcpySession'
import type { AndroidSdkPaths } from './sdkDiscovery'
import { AndroidStreamController } from './streamController'
import { ANDROID_QUALITY_PRESETS, type AndroidVideoEvent, type AndroidVideoFrame, type AndroidVideoMeta } from './types'
import { ScrcpyVideoRegistry } from './videoRegistry'

class BitWriter {
  private readonly bits: number[] = []
  bit(v: number): void {
    this.bits.push(v & 1)
  }
  writeBits(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i -= 1) {
      this.bit((value >> i) & 1)
    }
  }
  ue(value: number): void {
    const codeNum = value + 1
    const len = Math.floor(Math.log2(codeNum))
    for (let i = 0; i < len; i += 1) {
      this.bit(0)
    }
    this.writeBits(codeNum, len + 1)
  }
  toBuffer(): Buffer {
    const out = Buffer.alloc(Math.ceil(this.bits.length / 8))
    for (let i = 0; i < this.bits.length; i += 1) {
      if (this.bits[i]) {
        out[i >> 3] |= 1 << (7 - (i & 7))
      }
    }
    return out
  }
}

function buildTestSpsAnnexB(width: number, height: number): Buffer {
  const w = new BitWriter()
  w.writeBits(66, 8)
  w.writeBits(0, 8)
  w.writeBits(31, 8)
  w.ue(0)
  w.ue(0)
  w.ue(0)
  w.ue(0)
  w.ue(1)
  w.bit(0)
  const widthMbs = Math.ceil(width / 16)
  const heightMbs = Math.ceil(height / 16)
  w.ue(widthMbs - 1)
  w.ue(heightMbs - 1)
  w.bit(1)
  w.bit(1)
  const cropRight = (widthMbs * 16 - width) / 2
  const cropBottom = (heightMbs * 16 - height) / 2
  if (cropRight > 0 || cropBottom > 0) {
    w.bit(1)
    w.ue(0)
    w.ue(cropRight)
    w.ue(0)
    w.ue(cropBottom)
  } else {
    w.bit(0)
  }
  w.bit(0)
  const rbsp = w.toBuffer()
  const escaped: number[] = []
  let zeros = 0
  for (const byte of rbsp) {
    if (zeros >= 2 && byte <= 3) {
      escaped.push(3)
      zeros = 0
    }
    escaped.push(byte)
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67]), Buffer.from(escaped)])
}

const SDK: AndroidSdkPaths = {
  sdkRoot: '/sdk',
  adb: '/sdk/platform-tools/adb',
  emulator: '/sdk/emulator/emulator'
}

class FakeSocket extends EventEmitter {
  destroyed = false
  noDelay = false
  written: Buffer[] = []

  setNoDelay(enable = true): this {
    this.noDelay = enable
    return this
  }

  setTimeout(_ms: number, _cb?: () => void): this {
    return this
  }

  write(data: Buffer): boolean {
    this.written.push(Buffer.from(data))
    return true
  }

  destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true
      this.emit('close')
    }
    return this
  }
}

function makeFakeServerChild(): ChildProcess & {
  stdout: PassThrough
  stderr: PassThrough
  killMock: ReturnType<typeof vi.fn>
} {
  const child = new EventEmitter() as ChildProcess & {
    stdout: PassThrough
    stderr: PassThrough
    killMock: ReturnType<typeof vi.fn>
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.killMock = vi.fn(() => {
    child.emit('exit', 0, 'SIGTERM')
    return true
  })
  child.kill = child.killMock as unknown as ChildProcess['kill']
  return child
}

function makeHandshakeHeader(width: number, height: number): Buffer {
  const dummyAndName = Buffer.alloc(65, 0)
  dummyAndName.write('Pixel 8', 1, 'utf8')
  const meta = Buffer.alloc(12)
  meta.write('h264', 0, 'ascii')
  meta.writeUInt32BE(width, 4)
  meta.writeUInt32BE(height, 8)
  return Buffer.concat([dummyAndName, meta])
}

function makeScrcpyFramePacket(opts: {
  config?: boolean
  keyFrame?: boolean
  pts: bigint
  payload: Buffer
}): Buffer {
  const header = Buffer.alloc(12)
  let meta = opts.pts
  if (opts.config) {
    meta |= 1n << 63n
  }
  if (opts.keyFrame) {
    meta |= 1n << 62n
  }
  header.writeBigUInt64BE(meta, 0)
  header.writeUInt32BE(opts.payload.length, 8)
  return Buffer.concat([header, opts.payload])
}

describe('ScrcpyStreamSession', () => {
  it('deploys jar, forwards dynamic port, parses video & SPS rotation, routes control, and cleans up', async () => {
    const adbCalls: string[][] = []
    const runner: AndroidCommandRunner = async (_bin, args) => {
      adbCalls.push([...args])
      if (args.includes('forward') && !args.includes('--remove')) {
        return { stdout: '27183\n', stderr: '', code: 0 }
      }
      if (args.join(' ').includes('/dev/uhid')) {
        return { stdout: 'en-rUS-land-qwerty-v35\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }

    const fakeServer = makeFakeServerChild()
    const spawnCalls: string[][] = []
    const spawnServer = vi.fn((_adb: string, args: readonly string[]) => {
      spawnCalls.push([...args])
      return fakeServer
    })

    const sockets: FakeSocket[] = []
    const connectSocket = vi.fn((_port: number, _host: string) => {
      const sock = new FakeSocket()
      sockets.push(sock)
      if (sockets.length === 1) {
        // Simulate first attempt failing before server listens, forcing retry.
        queueMicrotask(() => sock.emit('error', new Error('ECONNREFUSED')))
      } else if (sockets.length === 2) {
        // Second attempt is the video socket delivering handshake + initial config + IDR frame.
        const initialConfig = makeScrcpyFramePacket({
          config: true,
          pts: 0n,
          payload: buildTestSpsAnnexB(1080, 1920)
        })
        const idr = makeScrcpyFramePacket({
          keyFrame: true,
          pts: 100n,
          payload: Buffer.from([0, 0, 0, 1, 0x65, 0xaa])
        })
        queueMicrotask(() => {
          sock.emit('data', Buffer.concat([makeHandshakeHeader(1080, 1920), initialConfig, idr]))
        })
      }
      return sock as unknown as Socket
    })

    const metas: AndroidVideoMeta[] = []
    const frames: AndroidVideoFrame[] = []
    const onClipboard = vi.fn().mockResolvedValue(true)
    const onClose = vi.fn()

    const session = await ScrcpyStreamSession.start(
      {
        runner,
        sdk: SDK,
        serial: 'emulator-5554',
        localJarPath: '/tmp/scrcpy-server.jar',
        maxSize: 1080,
        maxFps: 60,
        videoBitRate: 6_000_000,
        clipboardAutosync: true,
        spawnServer,
        connectSocket,
        socketRetryIntervalMs: 1
      },
      {
        onMeta: (m) => metas.push(m),
        onFrame: (f) => frames.push(f),
        onError: () => {},
        onClose,
        onClipboard
      }
    )

    expect(session.uhidKeyboard).toBe(true)
    expect(session.videoSize()).toEqual({ width: 1080, height: 1920 })
    expect(metas).toEqual([{ codecId: 'h264', width: 1080, height: 1920 }])
    expect(frames).toHaveLength(2)
    expect(spawnCalls[0]).toContain('max_size=1080')
    expect(spawnCalls[0]).toContain('max_fps=60')
    expect(spawnCalls[0]).toContain('video_bit_rate=6000000')
    expect(spawnCalls[0]).toContain('clipboard_autosync=true')

    // Control socket (3rd created socket) should have TCP_NODELAY enabled and accept writes.
    const controlSocket = sockets[2]
    expect(controlSocket.noDelay).toBe(true)
    expect(session.sendControl(encodeSetClipboard('hello', false))).toBe(true)
    expect(controlSocket.written).toHaveLength(1)
    expect(session.lastClipboardText()).toBe('hello')

    // Simulate rotated SPS config packet on the video socket.
    const videoSocket = sockets[1]
    videoSocket.emit(
      'data',
      makeScrcpyFramePacket({
        config: true,
        pts: 200n,
        payload: buildTestSpsAnnexB(1920, 1080)
      })
    )
    expect(session.videoSize()).toEqual({ width: 1920, height: 1080 })
    expect(metas.at(-1)).toEqual({ codecId: 'h264', width: 1920, height: 1080 })

    // Teardown kills server, closes sockets, and removes adb forward.
    session.close()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(fakeServer.killMock).toHaveBeenCalledTimes(1)
    expect(videoSocket.destroyed).toBe(true)
    expect(controlSocket.destroyed).toBe(true)
    expect(adbCalls).toContainEqual(['-s', 'emulator-5554', 'forward', '--remove', 'tcp:27183'])
  })

  it('rejects startup cleanly when scrcpy-server exits before emitting video meta', async () => {
    const runner: AndroidCommandRunner = async (_bin, args) => {
      if (args.includes('forward') && !args.includes('--remove')) {
        return { stdout: '27184\n', stderr: '', code: 0 }
      }
      return { stdout: '', stderr: '', code: 0 }
    }
    const fakeServer = makeFakeServerChild()
    const spawnServer = vi.fn(() => {
      queueMicrotask(() => {
        fakeServer.stderr.write('ERROR: Could not open video stream\n')
        fakeServer.emit('exit', 1, null)
      })
      return fakeServer
    })
    const connectSocket = vi.fn(() => new FakeSocket() as unknown as Socket)

    await expect(
      ScrcpyStreamSession.start(
        {
          runner,
          sdk: SDK,
          serial: 'emulator-5554',
          localJarPath: '/tmp/scrcpy-server.jar',
          spawnServer,
          connectSocket,
          socketRetryIntervalMs: 1
        },
        {
          onMeta: () => {},
          onFrame: () => {},
          onError: () => {},
          onClose: () => {}
        }
      )
    ).rejects.toThrow(/Could not open video stream/)
  })
})

describe('AndroidStreamController quality switching', () => {
  it('restarts scrcpy stream cleanly on setQuality with new preset params while preserving subscribers', async () => {
    const registry = new ScrcpyVideoRegistry()
    const launchedQualities: string[] = []
    const closedSessions: string[] = []

    const controller = new AndroidStreamController({
      runner: async () => ({ stdout: '', stderr: '', code: 0 }),
      sdk: () => SDK,
      ensureJar: async () => '/cache/scrcpy-server-v2.4.jar',
      registry,
      startStreamSession: async ({ serial, quality, registry: reg, preserveSubscribers }) => {
        launchedQualities.push(quality)
        const cfg = ANDROID_QUALITY_PRESETS[quality]
        const token = reg.register(
          serial,
          () => {
            closedSessions.push(quality)
          },
          quality,
          { preserveSubscribers }
        )
        reg.pushMeta(serial, { codecId: 'h264', width: cfg.maxSize, height: 720 }, token)
        return {
          info: {
            deviceId: serial,
            platform: 'android',
            streamCodec: 'h264',
            quality,
            qualityConfig: cfg,
            videoSize: { width: cfg.maxSize, height: 720 }
          },
          handle: {
            quality,
            close: () => reg.stop(serial, token)
          }
        }
      }
    })

    // Start with default 'standard' preset; concurrent starts deduplicate.
    const [info1, info2] = await Promise.all([
      controller.start('emulator-5554'),
      controller.start('emulator-5554')
    ])
    expect(info1.quality).toBe('standard')
    expect(info1.qualityConfig).toEqual({ maxSize: 1080, maxFps: 30, videoBitRate: 1_800_000 })
    expect(info2.quality).toBe('standard')
    expect(launchedQualities).toEqual(['standard'])

    const events: AndroidVideoEvent[] = []
    registry.subscribe('emulator-5554', (e) => events.push(e))

    // Switch quality to 'hd60': cleanly closes old session and restarts with hd60 without ending subscriber.
    const upgraded = await controller.setQuality('emulator-5554', 'hd60')
    expect(upgraded?.quality).toBe('hd60')
    expect(upgraded?.qualityConfig).toEqual({ maxSize: 1440, maxFps: 60, videoBitRate: 5_000_000 })
    expect(launchedQualities).toEqual(['standard', 'hd60'])
    expect(closedSessions).toEqual(['standard'])
    expect(events.some((e) => e.type === 'end')).toBe(false)

    // Calling setQuality with the same preset is a no-op.
    await controller.setQuality('emulator-5554', 'hd60')
    expect(launchedQualities).toEqual(['standard', 'hd60'])

    // Switch quality to 'native': passes maxSize=0 (unscaled), 60fps, 8 Mbps.
    const native = await controller.setQuality('emulator-5554', 'native')
    expect(native?.quality).toBe('native')
    expect(native?.qualityConfig).toEqual({ maxSize: 0, maxFps: 60, videoBitRate: 8_000_000 })
    expect(launchedQualities).toEqual(['standard', 'hd60', 'native'])
    expect(closedSessions).toEqual(['standard', 'hd60'])
    expect(events.some((e) => e.type === 'end')).toBe(false)

    // Setting quality on an inactive device remembers it for the next start.
    expect(await controller.setQuality('ZX1G22', 'smooth')).toBeNull()
    expect(controller.getQuality('ZX1G22')).toBe('smooth')
    const physicalInfo = await controller.start('ZX1G22')
    expect(physicalInfo.quality).toBe('smooth')
    expect(physicalInfo.qualityConfig).toEqual({ maxSize: 720, maxFps: 24, videoBitRate: 800_000 })

    controller.stopAll()
    expect(registry.has('emulator-5554')).toBe(false)
    expect(registry.has('ZX1G22')).toBe(false)
  })
})
