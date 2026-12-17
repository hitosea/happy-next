/**
 * scrcpy-server control protocol v2.4 binary message encoders/decoders.
 * Every multi-byte field is big-endian to match scrcpy-server's ByteBuffer reads.
 */

export const SCRCPY_CONTROL_MSG_TYPE = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  SET_CLIPBOARD: 9,
  UHID_CREATE: 12,
  UHID_INPUT: 13
} as const

export type ScrcpyKeyAction = 'down' | 'up'
export type ScrcpyTouchAction = 'down' | 'up' | 'move'

// POINTER_ID_GENERIC_FINGER (-2 as u64): the server injects it as a touchscreen finger.
export const SCRCPY_POINTER_ID_GENERIC_FINGER = BigInt.asUintN(64, -2n)
// The official scrcpy client caps one inject-text message at 300 UTF-8 bytes.
export const SCRCPY_INJECT_TEXT_MAX_BYTES = 300
// CONTROL_MSG_CLIPBOARD_TEXT_MAX_LENGTH: 256 KiB server buffer minus the 14-byte header.
export const SCRCPY_CLIPBOARD_TEXT_MAX_BYTES = (1 << 18) - 14

const KEY_ACTION_CODE: Record<ScrcpyKeyAction, number> = { down: 0, up: 1 }
const TOUCH_ACTION_CODE: Record<ScrcpyTouchAction, number> = { down: 0, up: 1, move: 2 }

// AMOTION_EVENT_BUTTON_PRIMARY, as the official client sends for primary touches.
const BUTTON_PRIMARY = 1

// Matches sc_float_to_u16fp: 1.0 is 0xFFFF, anything lower is floor(pressure * 2^16).
function encodePressure(pressure: number): number {
  if (!(pressure > 0)) {
    return 0
  }
  if (pressure >= 1) {
    return 0xffff
  }
  return Math.floor(pressure * 0x10000)
}

export function encodeInjectTouchEvent(params: {
  action: ScrcpyTouchAction
  pointerId?: bigint
  x: number
  y: number
  screenWidth: number
  screenHeight: number
  pressure?: number
}): Buffer {
  const pressure = params.pressure ?? (params.action === 'up' ? 0 : 1)
  const buf = Buffer.alloc(32)
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_TOUCH_EVENT, 0)
  buf.writeUInt8(TOUCH_ACTION_CODE[params.action], 1)
  buf.writeBigUInt64BE(params.pointerId ?? SCRCPY_POINTER_ID_GENERIC_FINGER, 2)
  buf.writeInt32BE(params.x, 10)
  buf.writeInt32BE(params.y, 14)
  buf.writeUInt16BE(params.screenWidth, 18)
  buf.writeUInt16BE(params.screenHeight, 20)
  buf.writeUInt16BE(encodePressure(pressure), 22)
  buf.writeUInt32BE(BUTTON_PRIMARY, 24)
  buf.writeUInt32BE(params.action === 'up' ? 0 : BUTTON_PRIMARY, 28)
  return buf
}

export function encodeInjectKeycode(params: {
  action: ScrcpyKeyAction
  keycode: number
  repeat?: number
  metaState?: number
}): Buffer {
  const buf = Buffer.alloc(14)
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_KEYCODE, 0)
  buf.writeUInt8(KEY_ACTION_CODE[params.action], 1)
  buf.writeInt32BE(params.keycode, 2)
  buf.writeInt32BE(params.repeat ?? 0, 6)
  buf.writeInt32BE(params.metaState ?? 0, 10)
  return buf
}

/** Splits text on Unicode code point boundaries so no chunk exceeds SCRCPY_INJECT_TEXT_MAX_BYTES. */
export function splitScrcpyInjectText(text: string): string[] {
  const chunks: string[] = []
  let chunk = ''
  let chunkBytes = 0
  for (const codePoint of text) {
    const bytes = Buffer.byteLength(codePoint, 'utf8')
    if (chunkBytes + bytes > SCRCPY_INJECT_TEXT_MAX_BYTES) {
      chunks.push(chunk)
      chunk = ''
      chunkBytes = 0
    }
    chunk += codePoint
    chunkBytes += bytes
  }
  if (chunk) {
    chunks.push(chunk)
  }
  return chunks
}

export function encodeInjectText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length > SCRCPY_INJECT_TEXT_MAX_BYTES) {
    throw new RangeError('scrcpy inject-text payload exceeds 300 bytes; split it first')
  }
  const buf = Buffer.alloc(5 + payload.length)
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.INJECT_TEXT, 0)
  buf.writeUInt32BE(payload.length, 1)
  payload.copy(buf, 5)
  return buf
}

/**
 * Sets the device clipboard and, when `paste` is true, injects KEYCODE_PASTE.
 * Sequence 0 requests no acknowledgement to keep the message one-way.
 */
export function encodeSetClipboard(text: string, paste: boolean): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length > SCRCPY_CLIPBOARD_TEXT_MAX_BYTES) {
    throw new RangeError('scrcpy clipboard text exceeds the server message limit')
  }
  const buf = Buffer.alloc(14 + payload.length)
  buf.writeUInt8(SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD, 0)
  buf.writeBigUInt64BE(0n, 1)
  buf.writeUInt8(paste ? 1 : 0, 9)
  buf.writeUInt32BE(payload.length, 10)
  payload.copy(buf, 14)
  return buf
}

/** Extracts text from an encoded SET_CLIPBOARD message; returns null for other control types. */
export function decodeSetClipboardText(message: Buffer): string | null {
  return message[0] === SCRCPY_CONTROL_MSG_TYPE.SET_CLIPBOARD ? message.toString('utf8', 14) : null
}

function encodeUhidMessage(type: number, id: number, data: Buffer): Buffer {
  const buf = Buffer.alloc(5 + data.length)
  buf.writeUInt8(type, 0)
  buf.writeUInt16BE(id, 1)
  buf.writeUInt16BE(data.length, 3)
  data.copy(buf, 5)
  return buf
}

/** Creates a virtual HID device from its report descriptor for the lifetime of the server. */
export function encodeUhidCreate(id: number, reportDescriptor: Buffer): Buffer {
  return encodeUhidMessage(SCRCPY_CONTROL_MSG_TYPE.UHID_CREATE, id, reportDescriptor)
}

export function encodeUhidInput(id: number, report: Buffer): Buffer {
  return encodeUhidMessage(SCRCPY_CONTROL_MSG_TYPE.UHID_INPUT, id, report)
}
