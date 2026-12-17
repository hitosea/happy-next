import { FrameBuffer } from './frameBuffer'
import { decodeSetClipboardText } from './scrcpyProtocol'

// scrcpy server device messages v2.4: a 1-byte type, then payload.
const DEVICE_MSG_TYPE = { CLIPBOARD: 0, ACK_CLIPBOARD: 1, UHID_OUTPUT: 2 } as const
const ACK_CLIPBOARD_BYTES = 9
const LENGTH_HEADER_BYTES = 5
// Matches scrcpy server buffer ceiling; longer payloads indicate stream desync.
const MAX_MESSAGE_BYTES = 1 << 18

// Android 15 can echo our own clipboard write back within ~60 ms and report one copy twice.
export const SCRCPY_CLIPBOARD_ECHO_WINDOW_MS = 2_000

function nextMessageBytes(buffer: FrameBuffer): number | null {
  const type = buffer.peek(1)[0]
  if (type === DEVICE_MSG_TYPE.ACK_CLIPBOARD) {
    return ACK_CLIPBOARD_BYTES
  }
  if (type !== DEVICE_MSG_TYPE.CLIPBOARD && type !== DEVICE_MSG_TYPE.UHID_OUTPUT) {
    throw new Error(`unknown scrcpy device message type ${type}`)
  }
  if (buffer.length < LENGTH_HEADER_BYTES) {
    return null
  }
  const header = buffer.peek(LENGTH_HEADER_BYTES)
  // Clipboard: u32 text length. UHID output: u16 device id, u16 report length.
  const body = type === DEVICE_MSG_TYPE.CLIPBOARD ? header.readUInt32BE(1) : header.readUInt16BE(3)
  if (LENGTH_HEADER_BYTES + body > MAX_MESSAGE_BYTES) {
    throw new Error(`scrcpy device message of ${body} bytes exceeds the server limit`)
  }
  return LENGTH_HEADER_BYTES + body
}

/** Consumes complete device messages from `buffer` and returns all clipboard texts found. */
export function takeScrcpyClipboardTexts(buffer: FrameBuffer): string[] {
  const texts: string[] = []
  while (buffer.length > 0) {
    const bytes = nextMessageBytes(buffer)
    if (bytes === null || buffer.length < bytes) {
      break
    }
    const message = buffer.take(bytes)
    if (message[0] === DEVICE_MSG_TYPE.CLIPBOARD) {
      texts.push(message.toString('utf8', LENGTH_HEADER_BYTES))
    }
  }
  return texts
}

export type ScrcpyClipboardDelivery = (text: string) => false | Promise<boolean>

/**
 * Decodes scrcpy device-to-client control messages, deduplicates echoes of our own
 * `SET_CLIPBOARD` writes, and tracks the latest observed device clipboard text.
 */
export class ScrcpyDeviceClipboard {
  private readonly pending = new FrameBuffer()
  private recent: { text: string; until: number }[] = []
  private desynced = false
  private latestText: string | null = null

  lastText(): string | null {
    return this.latestText
  }

  /** Records outgoing control messages so echoed SET_CLIPBOARD writes are not re-delivered. */
  noteControlMessage(message: Buffer, now = Date.now()): void {
    const text = decodeSetClipboardText(message)
    if (text !== null) {
      this.latestText = text
      this.remember(text, now)
    }
  }

  read(chunk: Buffer, deliver?: ScrcpyClipboardDelivery, now = Date.now()): void {
    if (this.desynced) {
      return
    }
    this.pending.append(Buffer.from(chunk))
    let texts: string[]
    try {
      texts = takeScrcpyClipboardTexts(this.pending)
    } catch {
      this.desynced = true
      this.pending.clear()
      return
    }
    for (const text of texts) {
      if (!text) {
        continue
      }
      this.latestText = text
      if (this.recent.some((entry) => entry.text === text && entry.until > now)) {
        continue
      }
      if (!deliver) {
        continue
      }
      const written = deliver(text)
      if (written === false) {
        continue
      }
      const marker = this.remember(text, now)
      void written.then((ok) => {
        if (!ok) {
          this.recent = this.recent.filter((entry) => entry !== marker)
        }
      })
    }
  }

  private remember(text: string, now: number): { text: string; until: number } {
    const marker = { text, until: now + SCRCPY_CLIPBOARD_ECHO_WINDOW_MS }
    this.recent = this.recent.filter((entry) => entry.until > now && entry.text !== text)
    this.recent.push(marker)
    return marker
  }
}
