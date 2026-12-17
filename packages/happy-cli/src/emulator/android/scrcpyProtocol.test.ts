import { describe, expect, it, vi } from 'vitest'
import { FrameBuffer } from './frameBuffer'
import {
  SCRCPY_CLIPBOARD_ECHO_WINDOW_MS,
  ScrcpyDeviceClipboard,
  takeScrcpyClipboardTexts
} from './scrcpyClipboard'
import {
  SCRCPY_CONTROL_MSG_TYPE,
  SCRCPY_INJECT_TEXT_MAX_BYTES,
  decodeSetClipboardText,
  encodeInjectKeycode,
  encodeInjectText,
  encodeInjectTouchEvent,
  encodeSetClipboard,
  encodeUhidCreate,
  encodeUhidInput,
  splitScrcpyInjectText
} from './scrcpyProtocol'

function clipboardDeviceMessage(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const msg = Buffer.alloc(5 + payload.length)
  msg.writeUInt8(0, 0)
  msg.writeUInt32BE(payload.length, 1)
  payload.copy(msg, 5)
  return msg
}

function ackClipboardDeviceMessage(seq: bigint): Buffer {
  const msg = Buffer.alloc(9)
  msg.writeUInt8(1, 0)
  msg.writeBigUInt64BE(seq, 1)
  return msg
}

function uhidOutputDeviceMessage(id: number, data: Buffer): Buffer {
  const msg = Buffer.alloc(5 + data.length)
  msg.writeUInt8(2, 0)
  msg.writeUInt16BE(id, 1)
  msg.writeUInt16BE(data.length, 3)
  data.copy(msg, 5)
  return msg
}

describe('scrcpy control protocol encoders', () => {
  it('encodes touch down/move/up with exact 32-byte big-endian layout', () => {
    const down = encodeInjectTouchEvent({
      action: 'down',
      x: 100,
      y: 200,
      screenWidth: 1080,
      screenHeight: 1920
    })

    expect(down.length).toBe(32)
    expect(down.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT)
    expect(down.readUInt8(1)).toBe(0)
    expect(down.readBigInt64BE(2)).toBe(-2n)
    expect(down.readInt32BE(10)).toBe(100)
    expect(down.readInt32BE(14)).toBe(200)
    expect(down.readUInt16BE(18)).toBe(1080)
    expect(down.readUInt16BE(20)).toBe(1920)
    expect(down.readUInt16BE(22)).toBe(0xffff)
    expect(down.readUInt32BE(24)).toBe(1)
    expect(down.readUInt32BE(28)).toBe(1)

    const move = encodeInjectTouchEvent({
      action: 'move',
      x: 5,
      y: 6,
      screenWidth: 720,
      screenHeight: 1280
    })
    const up = encodeInjectTouchEvent({
      action: 'up',
      x: 5,
      y: 6,
      screenWidth: 720,
      screenHeight: 1280
    })
    expect(move.readUInt8(1)).toBe(2)
    expect(move.readUInt16BE(22)).toBe(0xffff)
    expect(up.readUInt8(1)).toBe(1)
    expect(up.readUInt16BE(22)).toBe(0)
    expect(up.readUInt32BE(28)).toBe(0)
  })

  it('encodes keycode events with repeat and metaState', () => {
    const buf = encodeInjectKeycode({ action: 'up', keycode: 82, repeat: 2, metaState: 0x41 })
    expect(buf.length).toBe(14)
    expect(buf.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE)
    expect(buf.readUInt8(1)).toBe(1)
    expect(buf.readInt32BE(2)).toBe(82)
    expect(buf.readInt32BE(6)).toBe(2)
    expect(buf.readInt32BE(10)).toBe(0x41)
  })

  it('splits inject-text on code point boundaries without exceeding 300 UTF-8 bytes', () => {
    const text = `${'a'.repeat(299)}ñ😀${'b'.repeat(400)}`
    const chunks = splitScrcpyInjectText(text)
    expect(chunks.join('')).toBe(text)
    expect(chunks.slice(0, 2)).toEqual(['a'.repeat(299), `ñ😀${'b'.repeat(294)}`])
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf8')).toBeLessThanOrEqual(SCRCPY_INJECT_TEXT_MAX_BYTES)
      expect(() => encodeInjectText(chunk)).not.toThrow()
    }
  })

  it('round-trips SET_CLIPBOARD messages and encodes UHID frames', () => {
    const msg = encodeSetClipboard('你好 world', true)
    expect(msg.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD)
    expect(msg.readBigUInt64BE(1)).toBe(0n)
    expect(msg.readUInt8(9)).toBe(1)
    expect(decodeSetClipboardText(msg)).toBe('你好 world')
    expect(decodeSetClipboardText(encodeInjectText('hi'))).toBeNull()

    const create = encodeUhidCreate(1, Buffer.from([0x05, 0x01]))
    expect(create.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.UHID_CREATE)
    expect(create.readUInt16BE(1)).toBe(1)
    expect(create.readUInt16BE(3)).toBe(2)

    const input = encodeUhidInput(1, Buffer.from([0x02, 0x00, 0x04, 0, 0, 0, 0, 0]))
    expect(input.readUInt8(0)).toBe(SCRCPY_CONTROL_MSG_TYPE.UHID_INPUT)
    expect(input.readUInt16BE(3)).toBe(8)
  })
})

describe('ScrcpyDeviceClipboard', () => {
  it('parses fragmented clipboard messages alongside ACK and UHID outputs', () => {
    const buf = new FrameBuffer()
    const combined = Buffer.concat([
      ackClipboardDeviceMessage(42n),
      uhidOutputDeviceMessage(1, Buffer.from([0x01])),
      clipboardDeviceMessage('copied text')
    ])
    buf.append(combined.subarray(0, 12))
    expect(takeScrcpyClipboardTexts(buf)).toEqual([])
    buf.append(combined.subarray(12))
    expect(takeScrcpyClipboardTexts(buf)).toEqual(['copied text'])
  })

  it('suppresses echoes of our own SET_CLIPBOARD writes and tracks lastText', () => {
    const clipboard = new ScrcpyDeviceClipboard()
    const deliver = vi.fn().mockResolvedValue(true)

    clipboard.noteControlMessage(encodeSetClipboard('from host', true), 1000)
    expect(clipboard.lastText()).toBe('from host')

    // Echo arriving within the window is suppressed.
    clipboard.read(clipboardDeviceMessage('from host'), deliver, 1100)
    expect(deliver).not.toHaveBeenCalled()

    // New text copied on the device is delivered once; duplicate within window is ignored.
    clipboard.read(clipboardDeviceMessage('from device'), deliver, 1200)
    clipboard.read(clipboardDeviceMessage('from device'), deliver, 1250)
    expect(deliver).toHaveBeenCalledTimes(1)
    expect(deliver).toHaveBeenCalledWith('from device')
    expect(clipboard.lastText()).toBe('from device')

    // Same text copied after the echo window expires is delivered again.
    clipboard.read(
      clipboardDeviceMessage('from device'),
      deliver,
      1200 + SCRCPY_CLIPBOARD_ECHO_WINDOW_MS + 1
    )
    expect(deliver).toHaveBeenCalledTimes(2)
  })
})
