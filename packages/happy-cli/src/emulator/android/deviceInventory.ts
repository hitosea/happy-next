import { adbDevicesArgs, parseAdbDevices, type AndroidAdbDevice } from './adbDevices'
import { listAvdsArgs, parseAvdList } from './avdManager'
import type { AndroidCommandRunner } from './commandRunner'
import { readAndroidDeviceMetadata } from './deviceMetadata'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type { AndroidDevice } from './types'

export async function listRunningAdbDevices(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths
): Promise<AndroidAdbDevice[]> {
  const result = await runner(sdk.adb, adbDevicesArgs)
  return parseAdbDevices(result.stdout).filter((device) => device.state === 'device')
}

/**
 * Every ADB device regardless of state (including booting/offline/unauthorized).
 * Returns null when `adb devices` fails so callers can distinguish a failed census from zero devices.
 */
export async function listConfirmedAdbDevices(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths
): Promise<AndroidAdbDevice[] | null> {
  const result = await runner(sdk.adb, adbDevicesArgs)
  return result.code === 0 ? parseAdbDevices(result.stdout) : null
}

export async function listConfirmedAdbSerials(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths
): Promise<string[] | null> {
  return (await listConfirmedAdbDevices(runner, sdk))?.map((device) => device.serial) ?? null
}

export async function listAvdNames(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths
): Promise<string[]> {
  if (!sdk.emulator) {
    return []
  }
  const result = await runner(sdk.emulator, listAvdsArgs)
  return result.code === 0 ? parseAvdList(result.stdout) : []
}

export async function resolveRunningAvdNames(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  devices: AndroidAdbDevice[]
): Promise<Map<string, string>> {
  const names = new Map<string, string>()
  await Promise.all(
    devices
      .filter((device) => device.isEmulator && device.state === 'device')
      .map(async (device) => {
        const out = await runner(sdk.adb, ['-s', device.serial, 'emu', 'avd', 'name'])
        const name = firstNonStatusLine(out.stdout)
        if (name) {
          names.set(device.serial, name)
        }
      })
  )
  return names
}

export async function findRunningAvdSerial(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  avdName: string,
  devices: AndroidAdbDevice[]
): Promise<string | null> {
  const names = await resolveRunningAvdNames(runner, sdk, devices)
  for (const [serial, name] of names) {
    if (name === avdName) {
      return serial
    }
  }
  return null
}

export async function listAndroidDevices(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  options: { includeSystemMetadata?: boolean; env?: NodeJS.ProcessEnv } = {}
): Promise<AndroidDevice[]> {
  const [adbDevices, avds] = await Promise.all([
    listConfirmedAdbDevices(runner, sdk),
    listAvdNames(runner, sdk)
  ])
  const connected = adbDevices ?? []
  const runningAvdBySerial = await resolveRunningAvdNames(runner, sdk, connected)
  const devices = mergeAndroidDevices(connected, avds, runningAvdBySerial)
  if (options.includeSystemMetadata === false) {
    return devices
  }
  return Promise.all(
    devices.map(async (device) => ({
      ...device,
      ...(await readAndroidDeviceMetadata(device, runner, sdk, options.env).catch(() => ({})))
    }))
  )
}

// adb appends an OK status line after the AVD name.
function firstNonStatusLine(stdout: string): string | null {
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (line !== '' && line !== 'OK') {
      return line
    }
  }
  return null
}

export function mergeAndroidDevices(
  adbDevices: AndroidAdbDevice[],
  avds: string[],
  runningAvdBySerial: Map<string, string>
): AndroidDevice[] {
  const devices: AndroidDevice[] = []
  const bootedAvdNames = new Set(runningAvdBySerial.values())

  for (const device of adbDevices) {
    const avdName = runningAvdBySerial.get(device.serial)
    const kind = device.isEmulator ? 'avd' : 'physical'
    devices.push({
      id: device.serial,
      platform: 'android',
      kind,
      name: avdName ?? device.model ?? device.serial,
      state: device.state === 'device' ? 'booted' : 'offline',
      ...(avdName ? { avdName } : {})
    })
  }

  for (const avd of avds) {
    if (bootedAvdNames.has(avd)) {
      continue
    }
    devices.push({
      id: avd,
      platform: 'android',
      kind: 'avd',
      name: avd,
      state: 'shutdown',
      avdName: avd
    })
  }

  return devices
}
