import {
  androidButtonKeycode,
  normalizedToDevicePixels,
  touchPhaseToScrcpyAction
} from './inputMapping'
import { encodeInjectKeycode, encodeInjectTouchEvent } from './scrcpyProtocol'
import type { ScrcpyControlTarget } from './scrcpySession'
import type { AndroidGesturePoint, AndroidTouchPhase } from './types'

// KEYCODE_SHIFT_LEFT and AMETA_SHIFT_ON | AMETA_SHIFT_LEFT_ON.
const KEYCODE_SHIFT_LEFT = 59
const META_SHIFT = 0x41

const DEFAULT_GESTURE_DURATION_MS = 300
const GESTURE_STEP_MS = 16

export function sendScrcpyTouch(
  control: ScrcpyControlTarget,
  phase: AndroidTouchPhase,
  x: number,
  y: number
): boolean {
  const size = control.videoSize()
  if (!size) {
    return false
  }
  const pixel = normalizedToDevicePixels(x, y, size)
  return control.sendControl(
    encodeInjectTouchEvent({
      action: touchPhaseToScrcpyAction(phase),
      x: pixel.x,
      y: pixel.y,
      screenWidth: size.width,
      screenHeight: size.height
    })
  )
}

export function sendScrcpyTap(control: ScrcpyControlTarget, x: number, y: number): boolean {
  return sendScrcpyTouch(control, 'down', x, y) && sendScrcpyTouch(control, 'up', x, y)
}

export async function sendScrcpyDoubleTap(
  control: ScrcpyControlTarget,
  x: number,
  y: number,
  sleep: (ms: number) => Promise<void>,
  intervalMs = 80
): Promise<boolean> {
  if (!sendScrcpyTap(control, x, y)) {
    return false
  }
  await sleep(intervalMs)
  return sendScrcpyTap(control, x, y)
}

export async function sendScrcpyLongPress(
  control: ScrcpyControlTarget,
  x: number,
  y: number,
  sleep: (ms: number) => Promise<void>,
  durationMs = 600
): Promise<boolean> {
  if (!sendScrcpyTouch(control, 'down', x, y)) {
    return false
  }
  await sleep(Math.max(100, durationMs))
  return sendScrcpyTouch(control, 'up', x, y)
}

function gestureSamples(
  points: readonly AndroidGesturePoint[],
  durationMs: number
): { x: number; y: number }[] {
  const segments = points.length - 1
  const stepsPerSegment = Math.max(1, Math.ceil(durationMs / GESTURE_STEP_MS / segments))
  const samples = [{ x: points[0].x, y: points[0].y }]
  for (let index = 1; index < points.length; index += 1) {
    const from = points[index - 1]
    const to = points[index]
    for (let step = 1; step <= stepsPerSegment; step += 1) {
      const t = step / stepsPerSegment
      samples.push({ x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t })
    }
  }
  return samples
}

export async function sendScrcpyGesture(
  control: ScrcpyControlTarget,
  points: readonly AndroidGesturePoint[],
  sleep: (ms: number) => Promise<void>,
  durationMs = DEFAULT_GESTURE_DURATION_MS
): Promise<boolean> {
  if (points.length < 2) {
    return true
  }
  const samples = gestureSamples(points, Math.max(GESTURE_STEP_MS, durationMs))
  const first = samples[0]
  if (!sendScrcpyTouch(control, 'down', first.x, first.y)) {
    return false
  }
  for (let index = 1; index < samples.length; index += 1) {
    await sleep(GESTURE_STEP_MS)
    const sample = samples[index]
    const phase: AndroidTouchPhase = index === samples.length - 1 ? 'up' : 'move'
    if (!sendScrcpyTouch(control, phase, sample.x, sample.y)) {
      return false
    }
  }
  return true
}

export function sendScrcpyButton(
  control: ScrcpyControlTarget,
  name: string,
  modifiers: { shift?: boolean } = {}
): boolean {
  const keycode = androidButtonKeycode(name)
  const metaState = modifiers.shift ? META_SHIFT : 0
  const press = (action: 'down' | 'up', code: number, meta = metaState): boolean =>
    control.sendControl(encodeInjectKeycode({ action, keycode: code, metaState: meta }))
  if (!modifiers.shift) {
    return press('down', keycode) && press('up', keycode)
  }
  return (
    press('down', KEYCODE_SHIFT_LEFT) &&
    press('down', keycode) &&
    press('up', keycode) &&
    press('up', KEYCODE_SHIFT_LEFT, 0)
  )
}
