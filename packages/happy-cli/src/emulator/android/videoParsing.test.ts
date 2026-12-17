import { describe, expect, it, vi } from 'vitest'
import { FrameBuffer } from './frameBuffer'
import { parseH264SpsPictureSize } from './h264Sps'
import {
  parseScrcpyVideoFrames,
  parseScrcpyVideoMeta
} from './scrcpyVideoParser'
import type { AndroidVideoEvent, AndroidVideoFrame } from './types'
import { MAX_GOP_FRAMES, ScrcpyVideoRegistry } from './videoRegistry'

const CONFIG_FLAG = 1n << 63n
const KEY_FRAME_FLAG = 1n << 62n

function makeScrcpyPacket(opts: {
  config?: boolean
  keyFrame?: boolean
  pts: bigint
  payload: Buffer
}): Buffer {
  const header = Buffer.alloc(12)
  let meta = opts.pts
  if (opts.config) {
    meta |= CONFIG_FLAG
  }
  if (opts.keyFrame) {
    meta |= KEY_FRAME_FLAG
  }
  header.writeBigUInt64BE(meta, 0)
  header.writeUInt32BE(opts.payload.length, 8)
  return Buffer.concat([header, opts.payload])
}

// Helper to build an Annex-B H.264 Baseline/High SPS with exact width/height.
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
    const byteLen = Math.ceil(this.bits.length / 8)
    const out = Buffer.alloc(byteLen)
    for (let i = 0; i < this.bits.length; i += 1) {
      if (this.bits[i]) {
        out[i >> 3] |= 1 << (7 - (i & 7))
      }
    }
    return out
  }
}

function buildTestSpsAnnexB(width: number, height: number, profileIdc = 66): Buffer {
  const w = new BitWriter()
  w.writeBits(profileIdc, 8)
  w.writeBits(0, 8) // constraint flags
  w.writeBits(31, 8) // level 3.1
  w.ue(0) // seq_parameter_set_id
  if (profileIdc === 100) {
    w.ue(1) // chroma_format_idc = 4:2:0
    w.ue(0) // bit_depth_luma_minus8
    w.ue(0) // bit_depth_chroma_minus8
    w.bit(0) // qpprime_y_zero_transform_bypass_flag
    w.bit(0) // seq_scaling_matrix_present_flag
  }
  w.ue(0) // log2_max_frame_num_minus4
  w.ue(0) // pic_order_cnt_type
  w.ue(0) // log2_max_pic_order_cnt_lsb_minus4
  w.ue(1) // max_num_ref_frames
  w.bit(0) // gaps_in_frame_num_value_allowed_flag

  const widthMbs = Math.ceil(width / 16)
  const heightMbs = Math.ceil(height / 16)
  w.ue(widthMbs - 1)
  w.ue(heightMbs - 1)
  w.bit(1) // frame_mbs_only_flag = 1
  w.bit(1) // direct_8x8_inference_flag

  const cropRight = (widthMbs * 16 - width) / 2
  const cropBottom = (heightMbs * 16 - height) / 2
  if (cropRight > 0 || cropBottom > 0) {
    w.bit(1) // frame_cropping_flag
    w.ue(0) // left
    w.ue(cropRight)
    w.ue(0) // top
    w.ue(cropBottom)
  } else {
    w.bit(0)
  }
  w.bit(0) // vui_parameters_present_flag
  const rbsp = w.toBuffer()
  // Escape any 00 00 00/01/02/03 sequences with emulation prevention byte 0x03.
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

describe('FrameBuffer', () => {
  it('peeks, takes, discards, and drains across fragmented chunks', () => {
    const fb = new FrameBuffer()
    fb.append(Buffer.from([1, 2]))
    fb.append(Buffer.from([3, 4, 5]))
    fb.append(Buffer.from([6]))

    expect(fb.length).toBe(6)
    expect(fb.peek(4)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(fb.take(3)).toEqual(Buffer.from([1, 2, 3]))
    expect(fb.length).toBe(3)
    fb.discard(1)
    expect(fb.drain()).toEqual(Buffer.from([5, 6]))
    expect(fb.length).toBe(0)
  })
})

describe('scrcpy video parser & Annex-B/AVCC conversion', () => {
  it('parses codec metadata and fragmented scrcpy video frames', () => {
    const metaBuf = Buffer.alloc(12)
    metaBuf.write('h264', 0, 'ascii')
    metaBuf.writeUInt32BE(1080, 4)
    metaBuf.writeUInt32BE(2400, 8)
    expect(parseScrcpyVideoMeta(metaBuf)).toEqual({ codecId: 'h264', width: 1080, height: 2400 })
    expect(parseScrcpyVideoMeta(metaBuf.subarray(0, 8))).toBeNull()

    const configPkt = makeScrcpyPacket({
      config: true,
      pts: 0n,
      payload: Buffer.from([0, 0, 0, 1, 0x67, 0x42])
    })
    const keyPkt = makeScrcpyPacket({
      keyFrame: true,
      pts: 12345n,
      payload: Buffer.from([0, 0, 0, 1, 0x65, 0x88, 0x84])
    })
    const stream = Buffer.concat([configPkt, keyPkt])
    const fb = new FrameBuffer()

    // Feed byte-by-byte until complete.
    const frames: AndroidVideoFrame[] = []
    for (let i = 0; i < stream.length; i += 3) {
      fb.append(stream.subarray(i, Math.min(i + 3, stream.length)))
      frames.push(...parseScrcpyVideoFrames(fb))
    }

    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({ config: true, keyFrame: false, pts: 0n })
    expect(frames[1]).toMatchObject({ config: false, keyFrame: true, pts: 12345n })
    expect(fb.length).toBe(0)
  })

  it('throws on oversized frame headers indicating stream desync', () => {
    const fb = new FrameBuffer()
    const badHeader = Buffer.alloc(12)
    badHeader.writeUInt32BE(20 * 1024 * 1024, 8)
    fb.append(badHeader)
    expect(() => parseScrcpyVideoFrames(fb)).toThrow(/stream desynced/)
  })
})

describe('parseH264SpsPictureSize', () => {
  it('parses Baseline and High profile SPS dimensions including cropping', () => {
    expect(parseH264SpsPictureSize(buildTestSpsAnnexB(1080, 1920, 66))).toEqual({
      width: 1080,
      height: 1920
    })
    expect(parseH264SpsPictureSize(buildTestSpsAnnexB(2400, 1080, 100))).toEqual({
      width: 2400,
      height: 1080
    })
    expect(parseH264SpsPictureSize(Buffer.from([0x00, 0x00, 0x01, 0x65, 0x01]))).toBeNull()
  })
})

describe('ScrcpyVideoRegistry', () => {
  it('replays meta, config, and bounded GOP with leading keyframe to late subscribers', () => {
    const registry = new ScrcpyVideoRegistry()
    const closeFn = vi.fn()
    const token = registry.register('emulator-5554', closeFn, 'standard')

    registry.pushMeta('emulator-5554', { codecId: 'h264', width: 1080, height: 1920 }, token)
    registry.pushFrame(
      'emulator-5554',
      { config: true, keyFrame: false, pts: 0n, data: Buffer.from([1]) },
      token
    )
    registry.pushFrame(
      'emulator-5554',
      { config: false, keyFrame: true, pts: 1n, data: Buffer.from([2]) },
      token
    )
    for (let i = 0; i < MAX_GOP_FRAMES + 10; i += 1) {
      registry.pushFrame(
        'emulator-5554',
        { config: false, keyFrame: false, pts: BigInt(i + 2), data: Buffer.from([3]) },
        token
      )
    }

    const events: AndroidVideoEvent[] = []
    const unsub = registry.subscribe('emulator-5554', (event) => events.push(event))
    expect(registry.isWatched('emulator-5554')).toBe(true)

    expect(events[0]).toEqual({
      type: 'meta',
      meta: { codecId: 'h264', width: 1080, height: 1920 }
    })
    expect(events[1]).toMatchObject({ type: 'frame', frame: { config: true } })
    // Leading keyframe is preserved even after bounding the GOP cache.
    expect(events[2]).toMatchObject({ type: 'frame', frame: { keyFrame: true, pts: 1n } })
    expect(events.length).toBe(2 + MAX_GOP_FRAMES)

    unsub()
    expect(registry.isWatched('emulator-5554')).toBe(false)
    registry.stop('emulator-5554', token)
    expect(closeFn).toHaveBeenCalledTimes(1)
  })

  it('preserves subscribers across quality restarts and ignores stale stop tokens', () => {
    const registry = new ScrcpyVideoRegistry()
    const closeOld = vi.fn()
    const closeNew = vi.fn()
    const oldToken = registry.register('emulator-5554', closeOld, 'standard')

    const events: AndroidVideoEvent[] = []
    registry.subscribe('emulator-5554', (event) => events.push(event))

    const newToken = registry.register('emulator-5554', closeNew, 'hd60', {
      preserveSubscribers: true
    })
    expect(closeOld).toHaveBeenCalledTimes(1)
    // Stale old close callback must not kill the new session.
    registry.stop('emulator-5554', oldToken)
    expect(registry.has('emulator-5554')).toBe(true)
    expect(events.some((e) => e.type === 'end')).toBe(false)

    registry.pushMeta('emulator-5554', { codecId: 'h264', width: 1080, height: 1920 }, newToken)
    expect(events).toContainEqual({
      type: 'meta',
      meta: { codecId: 'h264', width: 1080, height: 1920 }
    })

    registry.stop('emulator-5554', newToken)
    expect(closeNew).toHaveBeenCalledTimes(1)
    expect(events.at(-1)).toEqual({ type: 'end' })
  })
})
