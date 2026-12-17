import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { connect, type Socket } from 'node:net'
import { ensureAdbOk, type AndroidCommandRunner } from './commandRunner'
import { FrameBuffer } from './frameBuffer'
import { parseH264SpsPictureSize } from './h264Sps'
import { ScrcpyDeviceClipboard, type ScrcpyClipboardDelivery } from './scrcpyClipboard'
import {
  SCRCPY_DEVICE_JAR_PATH,
  pushScrcpyServerArgs,
  scrcpyForwardArgs,
  scrcpyRemoveForwardArgs,
  startScrcpyServerArgs
} from './scrcpyDeploy'
import { parseScrcpyVideoFrames, parseScrcpyVideoMeta } from './scrcpyVideoParser'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type { AndroidDeviceResolution, AndroidVideoFrame, AndroidVideoMeta } from './types'

const DEVICE_NAME_BYTES = 64
const DUMMY_BYTE = 1
const DYNAMIC_FORWARD_PORT = 0
const DEFAULT_SOCKET_MAX_ATTEMPTS = 100
const DEFAULT_SOCKET_RETRY_MS = 100
const DEFAULT_SOCKET_READINESS_TIMEOUT_MS = 2_000

// `am get-config` reports `-qwerty-` when a hardware keyboard is already attached.
const UHID_KEYBOARD_PROBE = 'test -r /dev/uhid -a -w /dev/uhid && am get-config'

export type SpawnServerFn = (adbPath: string, args: readonly string[]) => ChildProcess
export type ConnectSocketFn = (port: number, host: string) => Socket

export type ScrcpyStreamCallbacks = {
  onMeta: (meta: AndroidVideoMeta) => void
  onFrame: (frame: AndroidVideoFrame) => void
  onError: (message: string) => void
  onClose: () => void
  onClipboard?: ScrcpyClipboardDelivery
}

export type ScrcpyStreamOptions = {
  runner: AndroidCommandRunner
  sdk: AndroidSdkPaths
  serial: string
  localJarPath: string
  localPort?: number
  maxSize?: number
  maxFps?: number
  videoBitRate?: number
  clipboardAutosync?: boolean
  spawnServer?: SpawnServerFn
  connectSocket?: ConnectSocketFn
  socketMaxAttempts?: number
  socketRetryIntervalMs?: number
  socketReadinessTimeoutMs?: number
}

export type ScrcpyControlTarget = {
  /** Current video frame dimensions; scrcpy drops touch events sized for another frame. */
  videoSize(): AndroidDeviceResolution | null
  sendControl(message: Buffer): boolean
  /** True when the device already has a hardware keyboard and writable /dev/uhid. */
  readonly uhidKeyboard?: boolean
  /** Latest clipboard text observed on the control socket or sent via SET_CLIPBOARD. */
  lastClipboardText?(): string | null
}

function newScid(): string {
  // scrcpy expects a signed 32-bit scid formatted as eight hex digits.
  return (randomBytes(4).readUInt32BE(0) & 0x7fffffff).toString(16).padStart(8, '0')
}

function defaultSpawnServer(adbPath: string, args: readonly string[]): ChildProcess {
  return spawn(adbPath, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
}

export class ScrcpyStreamSession implements ScrcpyControlTarget {
  private server: ChildProcess | null = null
  private videoSocket: Socket | null = null
  private controlSocket: Socket | null = null
  private readonly pendingVideo = new FrameBuffer()
  private readonly deviceClipboard = new ScrcpyDeviceClipboard()
  private metaSeen = false
  private currentVideoSize: AndroidDeviceResolution | null = null
  private headerStripped = false
  private closed = false
  private retryTimer: NodeJS.Timeout | null = null
  private readonly ready: Promise<void>
  private resolveReady: (() => void) | null = null
  private rejectReady: ((error: Error) => void) | null = null
  uhidKeyboard = false

  private constructor(
    private readonly options: ScrcpyStreamOptions,
    private readonly callbacks: ScrcpyStreamCallbacks,
    private readonly scid: string,
    private port: number
  ) {
    this.ready = new Promise((resolve, reject) => {
      this.resolveReady = resolve
      this.rejectReady = reject
    })
  }

  static async start(
    options: ScrcpyStreamOptions,
    callbacks: ScrcpyStreamCallbacks
  ): Promise<ScrcpyStreamSession> {
    const scid = newScid()
    const port = options.localPort ?? DYNAMIC_FORWARD_PORT
    const session = new ScrcpyStreamSession(options, callbacks, scid, port)
    try {
      await session.deploy()
      session.spawnServer()
      session.connectSockets()
      await session.ready
    } catch (error) {
      session.close()
      throw error
    }
    return session
  }

  private async deploy(): Promise<void> {
    const { runner, sdk, serial, localJarPath } = this.options
    const [push, uhid] = await Promise.all([
      runner(sdk.adb, pushScrcpyServerArgs(serial, localJarPath, SCRCPY_DEVICE_JAR_PATH)),
      runner(sdk.adb, ['-s', serial, 'shell', UHID_KEYBOARD_PROBE])
        .then((result) => /-qwerty-/.test(result.stdout))
        .catch(() => false)
    ])
    ensureAdbOk(push, 'scrcpy server push')
    this.uhidKeyboard = uhid

    const forward = ensureAdbOk(
      await runner(sdk.adb, scrcpyForwardArgs(serial, this.port, this.scid)),
      'scrcpy port forward'
    )
    if (this.port === DYNAMIC_FORWARD_PORT) {
      const allocated = Number.parseInt(forward.stdout.trim(), 10)
      if (!Number.isFinite(allocated) || allocated <= 0) {
        throw new Error('adb did not return a local scrcpy forward port')
      }
      this.port = allocated
    }
  }

  private spawnServer(): void {
    const { sdk, serial, maxSize, maxFps, videoBitRate, clipboardAutosync } = this.options
    const spawnFn = this.options.spawnServer ?? defaultSpawnServer
    this.server = spawnFn(
      sdk.adb,
      startScrcpyServerArgs(serial, {
        scid: this.scid,
        maxSize,
        maxFps,
        videoBitRate,
        clipboardAutosync
      })
    )
    let serverLog = ''
    const capture = (chunk: Buffer): void => {
      if (serverLog.length < 4096) {
        serverLog += chunk.toString('utf8')
      }
    }
    this.server.stdout?.on('data', capture)
    this.server.stderr?.on('data', capture)
    this.server.on('error', (error) => this.fail(error.message))
    this.server.on('exit', () => {
      if (!this.metaSeen) {
        const detail = serverLog.trim()
        this.fail(
          detail
            ? `scrcpy server exited before video started: ${detail}`
            : 'scrcpy server exited before the video stream started'
        )
        return
      }
      this.close()
    })
  }

  private connectSockets(): void {
    this.openVideoSocket(0)
  }

  // adb can accept TCP before scrcpy is listening; require its dummy readiness byte first.
  private openVideoSocket(attempt: number): void {
    if (this.closed) {
      return
    }
    const connectFn = this.options.connectSocket ?? ((p: number, h: string) => connect(p, h))
    const maxAttempts = this.options.socketMaxAttempts ?? DEFAULT_SOCKET_MAX_ATTEMPTS
    const retryIntervalMs = this.options.socketRetryIntervalMs ?? DEFAULT_SOCKET_RETRY_MS
    const readinessTimeoutMs =
      this.options.socketReadinessTimeoutMs ?? DEFAULT_SOCKET_READINESS_TIMEOUT_MS

    const socket = connectFn(this.port, '127.0.0.1')
    let settled = false
    const retry = (): void => {
      if (settled || this.closed) {
        return
      }
      settled = true
      socket.destroy()
      if (attempt >= maxAttempts) {
        this.fail('scrcpy video stream did not start')
        return
      }
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null
        this.openVideoSocket(attempt + 1)
      }, retryIntervalMs)
    }

    socket.once('data', (chunk: Buffer) => {
      if (settled) {
        return
      }
      settled = true
      socket.setTimeout(0)
      this.videoSocket = socket
      socket.on('data', (next: Buffer) => this.handleVideoChunk(next))
      socket.on('error', (error) => this.fail(error.message))
      socket.on('close', () => {
        if (!this.closed) {
          this.close()
        }
      })
      this.handleVideoChunk(chunk)
      this.openControlSocket()
    })
    socket.once('error', retry)
    socket.once('close', retry)
    socket.setTimeout(readinessTimeoutMs, retry)
  }

  private openControlSocket(): void {
    if (this.closed) {
      return
    }
    const connectFn = this.options.connectSocket ?? ((p: number, h: string) => connect(p, h))
    const socket = connectFn(this.port, '127.0.0.1')
    socket.setNoDelay(true)
    socket.on('error', () => {
      // Control channel errors fall back to adb input via sendControl returning false.
    })
    socket.on('close', () => {
      if (this.controlSocket === socket) {
        this.controlSocket = null
      }
    })
    socket.on('data', (chunk: Buffer) => {
      this.deviceClipboard.read(chunk, this.callbacks.onClipboard)
    })
    this.controlSocket = socket
  }

  private handleVideoChunk(chunk: Buffer): void {
    const buffer = this.pendingVideo
    if (chunk.length > 0) {
      buffer.append(Buffer.from(chunk))
    }

    // First video socket bytes: 1-byte dummy readiness marker + 64-byte UTF-8 device name.
    if (!this.headerStripped) {
      const headerLen = DUMMY_BYTE + DEVICE_NAME_BYTES
      if (buffer.length < headerLen) {
        return
      }
      buffer.discard(headerLen)
      this.headerStripped = true
    }

    let shouldResolveReady = false
    if (!this.metaSeen) {
      if (buffer.length < 12) {
        return
      }
      const meta = parseScrcpyVideoMeta(buffer.peek(12))!
      this.metaSeen = true
      this.currentVideoSize = { width: meta.width, height: meta.height }
      this.callbacks.onMeta(meta)
      shouldResolveReady = true
      buffer.discard(12)
    }

    let frames: AndroidVideoFrame[]
    try {
      frames = parseScrcpyVideoFrames(buffer)
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error))
      return
    }

    if (shouldResolveReady) {
      this.resolveReady?.()
      this.resolveReady = null
      this.rejectReady = null
    }

    for (const frame of frames) {
      if (frame.config) {
        this.updateVideoSize(frame.data)
      }
      this.callbacks.onFrame(frame)
    }
  }

  // The encoder emits a new SPS config packet whenever the device rotates.
  private updateVideoSize(config: Buffer): void {
    const size = parseH264SpsPictureSize(config)
    const current = this.currentVideoSize
    if (!size || (size.width === current?.width && size.height === current.height)) {
      return
    }
    this.currentVideoSize = size
    this.callbacks.onMeta({ codecId: 'h264', width: size.width, height: size.height })
  }

  videoSize(): AndroidDeviceResolution | null {
    return this.currentVideoSize
  }

  lastClipboardText(): string | null {
    return this.deviceClipboard.lastText()
  }

  sendControl(message: Buffer): boolean {
    const socket = this.controlSocket
    if (this.closed || !socket || socket.destroyed) {
      return false
    }
    this.deviceClipboard.noteControlMessage(message)
    socket.write(message)
    return true
  }

  private fail(message: string): void {
    if (this.closed) {
      return
    }
    this.rejectReady?.(new Error(message))
    this.resolveReady = null
    this.rejectReady = null
    this.callbacks.onError(message)
    this.close()
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = null
    }
    this.videoSocket?.destroy()
    this.controlSocket?.destroy()
    this.videoSocket = null
    this.controlSocket = null
    this.server?.kill()
    this.server = null
    if (this.port > 0) {
      void this.options
        .runner(this.options.sdk.adb, scrcpyRemoveForwardArgs(this.options.serial, this.port))
        .catch(() => {})
    }
    this.callbacks.onClose()
  }
}
