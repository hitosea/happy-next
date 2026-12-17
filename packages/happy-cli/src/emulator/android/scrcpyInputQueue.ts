import { AndroidEmulatorError } from './errors'
import { sendScrcpyButton } from './scrcpyControlInput'
import {
  SCRCPY_CLIPBOARD_TEXT_MAX_BYTES,
  encodeInjectText,
  encodeSetClipboard,
  splitScrcpyInjectText
} from './scrcpyProtocol'
import type { ScrcpyControlTarget } from './scrcpySession'
import {
  SCRCPY_UHID_KEYBOARD_READY_MS,
  claimScrcpyUhidKeyboard,
  createScrcpyUhidKeyboard,
  pressScrcpyUhidKey
} from './scrcpyUhidKeyboard'
import { isUSKeyboardText, planAndroidTextInput } from './textInputPlan'

// Apps read the clipboard asynchronously when handling KEYCODE_PASTE, so consecutive
// clipboard writes wait this long to avoid dropping/duplicating characters.
export const SCRCPY_PASTE_SETTLE_MS = 200

const MAX_QUEUED_PASTES = 4

type Queued = { done: (ok: boolean) => void } & (
  | { kind: 'text'; text: string; paste: boolean }
  | { kind: 'action'; send: () => boolean }
  | { kind: 'wait'; ms: number }
)

/**
 * Serializes keyboard & control actions per scrcpy control target.
 * US ASCII text uses `INJECT_TEXT`, while Unicode or explicit pastes use `SET_CLIPBOARD + paste`.
 */
class ScrcpyInputQueue {
  private readonly queued: Queued[] = []
  private draining = false
  private nextPasteAt = 0

  constructor(private readonly control: ScrcpyControlTarget) {}

  enqueue(item: Queued): boolean {
    if (
      item.kind === 'text' &&
      item.paste &&
      this.queued.filter((queued) => queued.kind === 'text' && queued.paste).length >=
        MAX_QUEUED_PASTES
    ) {
      return false
    }
    this.queued.push(item)
    if (!this.draining) {
      void this.drain()
    }
    return true
  }

  private async drain(): Promise<void> {
    this.draining = true
    try {
      for (let item = this.queued.shift(); item; item = this.queued.shift()) {
        if (item.kind === 'action') {
          item.done(runSafely(item.send))
          continue
        }
        if (item.kind === 'wait') {
          await sleep(item.ms)
          item.done(true)
          continue
        }
        if (!needsClipboard(item.text, item.paste)) {
          item.done(runSafely(() => this.inject(item.text)))
          continue
        }
        await sleep(this.nextPasteAt - Date.now())
        const batch = [item]
        let bytes = Buffer.byteLength(item.text, 'utf8')
        for (let next = this.queued[0]; !item.paste && isTypedText(next); next = this.queued[0]) {
          const nextBytes = Buffer.byteLength(next.text, 'utf8')
          if (
            batch.at(-1)?.text.endsWith('\n') ||
            bytes + nextBytes > SCRCPY_CLIPBOARD_TEXT_MAX_BYTES
          ) {
            break
          }
          this.queued.shift()
          batch.push(next)
          bytes += nextBytes
        }
        const ok = runSafely(() =>
          this.paste(batch.map((queued) => queued.text).join(''), item.paste)
        )
        this.nextPasteAt = Date.now() + SCRCPY_PASTE_SETTLE_MS
        for (const queued of batch) {
          queued.done(ok)
        }
      }
    } finally {
      this.draining = false
    }
  }

  private inject(text: string): boolean {
    return splitScrcpyInjectText(text.replaceAll('\r', '')).every((chunk) =>
      this.control.sendControl(encodeInjectText(chunk))
    )
  }

  private paste(text: string, paste: boolean): boolean {
    const plan = planAndroidTextInput(text, { paste, usKeys: false })
    if (plan.kind !== 'paste') {
      return false
    }
    const pasted = !plan.text || this.control.sendControl(encodeSetClipboard(plan.text, true))
    return (
      pasted &&
      Array.from({ length: plan.enterCount }).every(() => sendScrcpyButton(this.control, 'enter'))
    )
  }
}

function needsClipboard(text: string, paste: boolean): boolean {
  return !isUSKeyboardText(text) || (paste && /[\r\n]/.test(text))
}

function isTypedText(item: Queued | undefined): item is Queued & { kind: 'text' } {
  return item?.kind === 'text' && !item.paste
}

function runSafely(send: () => boolean): boolean {
  try {
    return send()
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve()
}

const queues = new WeakMap<ScrcpyControlTarget, ScrcpyInputQueue>()

function queueFor(control: ScrcpyControlTarget): ScrcpyInputQueue {
  let queue = queues.get(control)
  if (!queue) {
    queue = new ScrcpyInputQueue(control)
    queues.set(control, queue)
  }
  return queue
}

/** Types text, or with `paste: true` inserts via clipboard preserving newlines as text. */
export function sendScrcpyText(
  control: ScrcpyControlTarget,
  text: string,
  options: { paste?: boolean } = {}
): Promise<boolean> {
  const paste = options.paste === true
  if (
    needsClipboard(text, paste) &&
    Buffer.byteLength(text.replaceAll('\r', ''), 'utf8') > SCRCPY_CLIPBOARD_TEXT_MAX_BYTES
  ) {
    return Promise.reject(
      new AndroidEmulatorError(
        'emulator_unsupported',
        'Text is too long for a single Android clipboard paste.'
      )
    )
  }
  return new Promise((done, reject) => {
    const queued = queueFor(control).enqueue({ kind: 'text', text, paste, done })
    if (!queued) {
      reject(new AndroidEmulatorError('emulator_error', 'Too many pastes are queued for this device.'))
    }
  })
}

/** Presses a key on the session's UHID keyboard; falls back if the device has no UHID keyboard. */
export function sendScrcpyHidKey(
  control: ScrcpyControlTarget,
  key: { usage: number; shift: boolean },
  fallback: () => Promise<boolean>
): Promise<boolean> {
  if (!control.uhidKeyboard) {
    return fallback()
  }
  if (claimScrcpyUhidKeyboard(control)) {
    const queue = queueFor(control)
    queue.enqueue({ kind: 'action', send: () => createScrcpyUhidKeyboard(control), done: () => {} })
    queue.enqueue({ kind: 'wait', ms: SCRCPY_UHID_KEYBOARD_READY_MS, done: () => {} })
  }
  return sendScrcpyInOrder(control, () => pressScrcpyUhidKey(control, key.usage, key.shift))
}

export function sendScrcpyKey(
  control: ScrcpyControlTarget,
  name: string,
  modifiers: { shift?: boolean } = {}
): Promise<boolean> {
  return sendScrcpyInOrder(control, () => sendScrcpyButton(control, name, modifiers))
}

export function sendScrcpyInOrder(
  control: ScrcpyControlTarget,
  send: () => boolean
): Promise<boolean> {
  return new Promise((done) => queueFor(control).enqueue({ kind: 'action', send, done }))
}
