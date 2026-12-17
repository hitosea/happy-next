import { encodeUhidCreate, encodeUhidInput } from './scrcpyProtocol'
import type { ScrcpyControlTarget } from './scrcpySession'

const KEYBOARD_ID = 1
const LEFT_SHIFT_BIT = 0x02

// Standard boot keyboard HID report descriptor: modifier byte, reserved byte, 6 key slots, 5 LEDs.
const KEYBOARD_REPORT_DESCRIPTOR = Buffer.from([
  0x05, 0x01, 0x09, 0x06, 0xa1, 0x01, 0x05, 0x07, 0x19, 0xe0, 0x29, 0xe7, 0x15, 0x00, 0x25, 0x01,
  0x75, 0x01, 0x95, 0x08, 0x81, 0x02, 0x75, 0x08, 0x95, 0x01, 0x81, 0x01, 0x05, 0x08, 0x19, 0x01,
  0x29, 0x05, 0x75, 0x01, 0x95, 0x05, 0x91, 0x02, 0x75, 0x03, 0x95, 0x01, 0x91, 0x01, 0x05, 0x07,
  0x19, 0x00, 0x29, 0xff, 0x15, 0x00, 0x26, 0xff, 0x00, 0x75, 0x08, 0x95, 0x06, 0x81, 0x00, 0xc0
])

// Android needs a brief window to register the new UHID device before key reports are delivered.
export const SCRCPY_UHID_KEYBOARD_READY_MS = 250

const RELEASED = Buffer.alloc(8)
const keyboardsCreated = new WeakSet<ScrcpyControlTarget>()

/** Claims creation of the session's UHID keyboard; returns true only for the first caller. */
export function claimScrcpyUhidKeyboard(control: ScrcpyControlTarget): boolean {
  if (keyboardsCreated.has(control)) {
    return false
  }
  keyboardsCreated.add(control)
  return true
}

/** Creates the claimed keyboard; releases the claim if sending fails so a later call can retry. */
export function createScrcpyUhidKeyboard(control: ScrcpyControlTarget): boolean {
  const created = control.sendControl(encodeUhidCreate(KEYBOARD_ID, KEYBOARD_REPORT_DESCRIPTOR))
  if (!created) {
    keyboardsCreated.delete(control)
  }
  return created
}

/** Presses and releases a single USB HID usage key on the session's UHID keyboard. */
export function pressScrcpyUhidKey(
  control: ScrcpyControlTarget,
  usage: number,
  shift: boolean
): boolean {
  const pressed = Buffer.from([shift ? LEFT_SHIFT_BIT : 0, 0, usage, 0, 0, 0, 0, 0])
  return (
    control.sendControl(encodeUhidInput(KEYBOARD_ID, pressed)) &&
    control.sendControl(encodeUhidInput(KEYBOARD_ID, RELEASED))
  )
}
