import type { ScrcpyControlTarget } from './scrcpySession'
import type {
  AndroidQualityPreset,
  AndroidVideoFrame,
  AndroidVideoMeta,
  AndroidVideoSubscriber
} from './types'

// Bound high-motion GOP replay caches while retaining their leading keyframe.
export const MAX_GOP_FRAMES = 120

type RegistryEntry = {
  token: symbol
  quality: AndroidQualityPreset
  meta?: AndroidVideoMeta
  config?: AndroidVideoFrame
  gop: AndroidVideoFrame[]
  subscribers: Set<AndroidVideoSubscriber>
  close: () => void
  control?: ScrcpyControlTarget
}

/**
 * Tracks active scrcpy sessions per device serial, caching video metadata, H.264
 * SPS/PPS config, and the current GOP (starting from the latest IDR keyframe) so
 * late subscribers can start decoding immediately.
 */
export class ScrcpyVideoRegistry {
  private readonly entries = new Map<string, RegistryEntry>()

  register(
    deviceId: string,
    close: () => void,
    quality: AndroidQualityPreset,
    options?: { preserveSubscribers?: boolean }
  ): symbol {
    const token = Symbol(deviceId)
    const previous = this.entries.get(deviceId)
    const subscribers =
      options?.preserveSubscribers && previous
        ? new Set(previous.subscribers)
        : new Set<AndroidVideoSubscriber>()

    this.entries.set(deviceId, {
      token,
      quality,
      subscribers,
      gop: [],
      close
    })

    if (previous) {
      if (!options?.preserveSubscribers) {
        for (const subscriber of previous.subscribers) {
          subscriber({ type: 'end' })
        }
        previous.subscribers.clear()
      }
      previous.close()
    }

    return token
  }

  attachControl(deviceId: string, control: ScrcpyControlTarget, token?: symbol): void {
    const entry = this.entries.get(deviceId)
    if (entry && (!token || entry.token === token)) {
      entry.control = control
    }
  }

  control(deviceId: string): ScrcpyControlTarget | null {
    return this.entries.get(deviceId)?.control ?? null
  }

  meta(deviceId: string): AndroidVideoMeta | null {
    return this.entries.get(deviceId)?.meta ?? null
  }

  quality(deviceId: string): AndroidQualityPreset | null {
    return this.entries.get(deviceId)?.quality ?? null
  }

  pushMeta(deviceId: string, meta: AndroidVideoMeta, token?: symbol): void {
    const entry = this.entries.get(deviceId)
    if (!entry || (token && entry.token !== token)) {
      return
    }
    entry.meta = meta
    for (const subscriber of entry.subscribers) {
      subscriber({ type: 'meta', meta })
    }
  }

  pushFrame(deviceId: string, frame: AndroidVideoFrame, token?: symbol): void {
    const entry = this.entries.get(deviceId)
    if (!entry || (token && entry.token !== token)) {
      return
    }
    if (frame.config) {
      entry.config = frame
    } else if (frame.keyFrame) {
      entry.gop = [frame]
    } else if (entry.gop.length > 0 && entry.gop.length < MAX_GOP_FRAMES) {
      // Keep an unbroken H.264 prefix from the leading IDR keyframe; never splice out
      // intermediate P-frames (which would corrupt the H.264 reference chain for late joiners).
      entry.gop.push(frame)
    }
    for (const subscriber of entry.subscribers) {
      subscriber({ type: 'frame', frame })
    }
  }

  subscribe(deviceId: string, subscriber: AndroidVideoSubscriber): () => void {
    const entry = this.entries.get(deviceId)
    if (!entry) {
      subscriber({ type: 'end' })
      return () => {}
    }
    if (entry.meta) {
      subscriber({ type: 'meta', meta: entry.meta })
    }
    if (entry.config) {
      subscriber({ type: 'frame', frame: entry.config })
    }
    for (const frame of entry.gop) {
      subscriber({ type: 'frame', frame })
    }
    entry.subscribers.add(subscriber)
    return () => {
      entry.subscribers.delete(subscriber)
    }
  }

  stop(deviceId: string, token?: symbol): void {
    const entry = this.entries.get(deviceId)
    if (!entry || (token && entry.token !== token)) {
      return
    }
    this.entries.delete(deviceId)
    entry.close()
    for (const subscriber of entry.subscribers) {
      subscriber({ type: 'end' })
    }
    entry.subscribers.clear()
  }

  stopAll(): void {
    for (const deviceId of Array.from(this.entries.keys())) {
      this.stop(deviceId)
    }
  }

  has(deviceId: string): boolean {
    return this.entries.has(deviceId)
  }

  isWatched(deviceId: string): boolean {
    return (this.entries.get(deviceId)?.subscribers.size ?? 0) > 0
  }
}
