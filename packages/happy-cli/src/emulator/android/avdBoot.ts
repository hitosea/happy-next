import { spawn, type ChildProcess } from 'node:child_process'
import { bootCompletedArgs, isBootCompleted } from './adbDevices'
import { bootAvdArgs } from './avdManager'
import type { AndroidCommandRunner } from './commandRunner'
import {
  findRunningAvdSerial,
  listAvdNames,
  listConfirmedAdbDevices,
  listRunningAdbDevices
} from './deviceInventory'
import { AndroidEmulatorError } from './errors'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type { AndroidBootAvdOptions } from './types'

export type SpawnEmulatorFn = (emulatorPath: string, args: readonly string[]) => ChildProcess

export type AndroidBootInternalOptions = AndroidBootAvdOptions & {
  bootTimeoutMs: number
  pollIntervalMs: number
  sleep: (ms: number) => Promise<void>
  spawnEmulator?: SpawnEmulatorFn
}

type AvdLaunch = {
  failureDetail: () => string | null
  closeOutput: () => void
}

const OUTPUT_TAIL_BYTES = 4096
const EXIT_DETAIL_LINES = 3
// adb lists a new emulator ~1.5 s after launch; require a couple polls before failing on lock exit.
const ADB_REGISTRATION_POLLS = 2

function createTailBuffer(maxBytes: number): { write: (chunk: Buffer | string) => void; text: () => string } {
  let content = ''
  return {
    write: (chunk: Buffer | string) => {
      const piece = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      content += piece
      if (content.length > maxBytes) {
        content = content.slice(content.length - maxBytes)
      }
    },
    text: () => content
  }
}

export async function bootAndroidDevice(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  deviceOrName: string,
  options: AndroidBootInternalOptions
): Promise<string> {
  const running = await listRunningAdbDevices(runner, sdk)
  if (running.some((device) => device.serial === deviceOrName)) {
    return deviceOrName
  }
  const existing = await findRunningAvdSerial(runner, sdk, deviceOrName, running)
  if (existing) {
    return existing
  }

  // Reject stale serials before launching an invalid AVD and waiting out the boot timeout.
  const avds = await listAvdNames(runner, sdk)
  if (!sdk.emulator || !avds.includes(deviceOrName)) {
    throw new AndroidEmulatorError(
      'emulator_device_not_found',
      `Unknown Android device or AVD: ${deviceOrName}`
    )
  }

  const known = new Set(running.map((device) => device.serial))
  const launch = launchAvd(sdk.emulator, deviceOrName, options)
  try {
    return await waitForNewBootedSerial(runner, sdk, deviceOrName, known, launch, options)
  } finally {
    launch.closeOutput()
  }
}

function defaultSpawnEmulator(emulatorPath: string, args: readonly string[]): ChildProcess {
  return spawn(emulatorPath, [...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
}

function launchAvd(
  emulatorPath: string,
  avdName: string,
  options: AndroidBootInternalOptions
): AvdLaunch {
  const spawnFn = options.spawnEmulator ?? defaultSpawnEmulator
  const args = bootAvdArgs(avdName, {
    ...options,
    noWindow: options.noWindow ?? true
  })
  const child = spawnFn(emulatorPath, args)
  const output = createTailBuffer(OUTPUT_TAIL_BYTES)
  let endReason: string | null = null

  child.stdout?.on('data', output.write)
  child.stderr?.on('data', output.write)
  child.on('error', (error) => {
    endReason ??= error.message
  })
  // A clean exit may be a launcher handing off to qemu, so only failed exits end the wait early.
  child.on('exit', (code, signal) => {
    if (signal || code !== 0) {
      endReason ??= signal ? `signal ${signal}` : `exit code ${code}`
    }
  })
  child.unref?.()

  return {
    failureDetail: () =>
      endReason === null ? null : emulatorExitDetail(output.text()) || endReason,
    closeOutput: () => {
      child.stdout?.destroy()
      child.stderr?.destroy()
    }
  }
}

async function waitForNewBootedSerial(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  avdName: string,
  known: Set<string>,
  launch: AvdLaunch,
  options: AndroidBootInternalOptions
): Promise<string> {
  const deadline = performance.now() + options.bootTimeoutMs
  for (let poll = 0; performance.now() < deadline; poll += 1) {
    const failureDetail = launch.failureDetail()
    const devices = await listConfirmedAdbDevices(runner, sdk)
    const fresh = (devices ?? []).filter((device) => device.isEmulator && !known.has(device.serial))
    const serial = await findRunningAvdSerial(runner, sdk, avdName, fresh)
    if (serial) {
      const booted = await runner(sdk.adb, bootCompletedArgs(serial))
      if (isBootCompleted(booted.stdout)) {
        return serial
      }
    } else if (failureDetail !== null && devices !== null && poll >= ADB_REGISTRATION_POLLS) {
      throw new AndroidEmulatorError(
        'emulator_helper_failed',
        `Android AVD "${avdName}" exited before booting: ${failureDetail}`
      )
    }
    await options.sleep(options.pollIntervalMs)
  }
  throw new AndroidEmulatorError(
    'emulator_timeout',
    `Timed out waiting for Android AVD "${avdName}" to boot.`
  )
}

function emulatorExitDetail(output: string): string {
  return output
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-EXIT_DETAIL_LINES)
    .join('\n')
}
