import { AndroidEmulatorError } from './errors'
import type { ScrcpyTouchAction } from './scrcpyProtocol'
import type { AndroidDeviceResolution, AndroidOrientation, AndroidTouchPhase } from './types'

// Input uses normalized [0..1] coordinates; the last addressable pixel is dimension - 1.
function toPixel(normalized: number, dimension: number): number {
  const rounded = Math.round(normalized * dimension)
  const max = dimension - 1
  if (rounded < 0) {
    return 0
  }
  if (rounded > max) {
    return max
  }
  return rounded
}

export function normalizedToDevicePixels(
  x: number,
  y: number,
  size: AndroidDeviceResolution
): { x: number; y: number } {
  return {
    x: toPixel(x, size.width),
    y: toPixel(y, size.height)
  }
}

export function touchPhaseToScrcpyAction(phase: AndroidTouchPhase): ScrcpyTouchAction {
  switch (phase) {
    case 'down':
    case 'begin':
      return 'down'
    case 'move':
      return 'move'
    case 'up':
    case 'end':
      return 'up'
  }
}

// Android KeyEvent KEYCODE_* values, including common aliases and editing/navigation keys.
const BUTTON_KEYCODES: Readonly<Record<string, number>> = {
  home: 3,
  back: 4,
  dpad_up: 19,
  dpad_down: 20,
  dpad_left: 21,
  dpad_right: 22,
  volume_up: 24,
  volup: 24,
  volume_down: 25,
  voldown: 25,
  power: 26,
  lock: 26,
  tab: 61,
  enter: 66,
  backspace: 67,
  menu: 82,
  page_up: 92,
  page_down: 93,
  escape: 111,
  forward_delete: 112,
  move_home: 122,
  move_end: 123,
  recents: 187,
  app_switch: 187,
  recent: 187,
  overview: 187
}

export function androidButtonKeycode(name: string): number {
  const normalized = name.trim().toLowerCase()
  const keycode = BUTTON_KEYCODES[normalized]
  if (keycode === undefined) {
    throw new AndroidEmulatorError('emulator_error', `Unknown Android hardware button: ${name}`)
  }
  return keycode
}

export function orientationToUserRotation(orientation: AndroidOrientation | string): number {
  switch (orientation) {
    case 'landscape':
    case 'landscape_left':
      return 1
    case 'portrait_upside_down':
      return 2
    case 'landscape_right':
      return 3
    case 'portrait':
    default:
      return 0
  }
}
