/**
 * US keyboard character classification and text input planning
 * (adapted from Orca's MIT-licensed emulator keyboard/text plan helpers).
 */

type KeyUsage = {
  shift: boolean
  usage: number
}

function buildAsciiKeyUsages(): Record<string, KeyUsage> {
  const usages: Record<string, KeyUsage> = {}
  for (let index = 0; index < 26; index += 1) {
    const usage = 4 + index
    usages[String.fromCharCode(97 + index)] = { usage, shift: false }
    usages[String.fromCharCode(65 + index)] = { usage, shift: true }
  }

  const digits = '1234567890'
  const shiftedDigits = '!@#$%^&*()'
  for (let index = 0; index < digits.length; index += 1) {
    const usage = 30 + index
    usages[digits[index]] = { usage, shift: false }
    usages[shiftedDigits[index]] = { usage, shift: true }
  }

  const punctuation: [string, string, number][] = [
    ['-', '_', 45],
    ['=', '+', 46],
    ['[', '{', 47],
    [']', '}', 48],
    ['\\', '|', 49],
    [';', ':', 51],
    ["'", '"', 52],
    ['`', '~', 53],
    [',', '<', 54],
    ['.', '>', 55],
    ['/', '?', 56]
  ]
  for (const [plain, shifted, usage] of punctuation) {
    usages[plain] = { usage, shift: false }
    usages[shifted] = { usage, shift: true }
  }

  usages[' '] = { usage: 44, shift: false }
  usages['\n'] = { usage: 40, shift: false }
  usages['\t'] = { usage: 43, shift: false }
  return usages
}

const ASCII_KEY_USAGES: Readonly<Record<string, KeyUsage>> = buildAsciiKeyUsages()

/** Whether every character has a US keyboard key, so typing it as key events loses nothing. */
export function isUSKeyboardText(text: string): boolean {
  for (const char of text) {
    if (char !== '\r' && !Object.hasOwn(ASCII_KEY_USAGES, char)) {
      return false
    }
  }
  return true
}

/** Looks up the USB HID usage + shift modifier for a printable US ASCII character (or Enter/Tab). */
export function lookupUsHidKey(char: string): KeyUsage | null {
  return Object.hasOwn(ASCII_KEY_USAGES, char) ? ASCII_KEY_USAGES[char] : null
}

export type AndroidTextInputPlan =
  | { kind: 'keys' }
  | { kind: 'paste'; text: string; enterCount: number }

/**
 * Decides whether text should be sent via key/text injection or clipboard paste.
 * Typed trailing newlines stay Enter presses so `"text\n"` submits a field;
 * explicit pastes keep newlines as literal text.
 */
export function planAndroidTextInput(
  text: string,
  options: { paste: boolean; usKeys: boolean }
): AndroidTextInputPlan {
  if (options.paste) {
    return { kind: 'paste', text: text.replaceAll('\r', ''), enterCount: 0 }
  }
  if (options.usKeys && isUSKeyboardText(text)) {
    return { kind: 'keys' }
  }
  const body = text.replace(/[\r\n]+$/, '')
  const enterCount = (text.slice(body.length).match(/\n/g) ?? []).length
  return { kind: 'paste', text: body.replaceAll('\r', ''), enterCount }
}
