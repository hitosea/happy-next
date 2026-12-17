import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { parseWmSize, wmSizeArgs } from './adbDevices'
import type { AndroidCommandRunner } from './commandRunner'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type { AndroidDevice } from './types'

export type AndroidDeviceSystemMetadata = Pick<
  AndroidDevice,
  'osVersion' | 'apiLevel' | 'resolution'
>

export async function readAndroidDeviceMetadata(
  device: AndroidDevice,
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  env: NodeJS.ProcessEnv = process.env
): Promise<AndroidDeviceSystemMetadata> {
  if (device.state === 'booted') {
    const [propResult, sizeResult] = await Promise.all([
      runner(sdk.adb, ['-s', device.id, 'shell', 'getprop'], { timeoutMs: 5_000 }).catch(() => ({
        stdout: '',
        stderr: '',
        code: 1
      })),
      runner(sdk.adb, wmSizeArgs(device.id), { timeoutMs: 5_000 }).catch(() => ({
        stdout: '',
        stderr: '',
        code: 1
      }))
    ])
    const metadata: AndroidDeviceSystemMetadata = {}
    if (propResult.code === 0) {
      const osVersion = propResult.stdout.match(/\[ro\.build\.version\.release\]: \[([^\]]+)\]/)?.[1]
      const apiLevel = propResult.stdout.match(/\[ro\.build\.version\.sdk\]: \[([^\]]+)\]/)?.[1]
      if (osVersion) {
        metadata.osVersion = osVersion
      }
      if (apiLevel) {
        metadata.apiLevel = apiLevel
      }
    }
    if (sizeResult.code === 0) {
      const resolution = parseWmSize(sizeResult.stdout)
      if (resolution) {
        metadata.resolution = resolution
      }
    }
    return metadata
  }

  if (device.kind !== 'avd' || device.state !== 'shutdown') {
    return {}
  }

  const avdName = device.avdName ?? device.id
  if (/[\\/]/.test(avdName)) {
    return {}
  }

  const androidHome =
    env.ANDROID_USER_HOME || env.ANDROID_EMULATOR_HOME || join(homedir(), '.android')
  const avdHome = env.ANDROID_AVD_HOME || join(androidHome, 'avd')
  const ini = await readFile(join(avdHome, `${avdName}.ini`), 'utf8').catch(() => '')
  const configuredPath = ini.match(/^path=(.+)$/m)?.[1]?.trim()
  const avdPath =
    configuredPath && isAbsolute(configuredPath) ? configuredPath : join(avdHome, `${avdName}.avd`)
  const config = await readFile(join(avdPath, 'config.ini'), 'utf8').catch(() => '')
  if (!config) {
    return {}
  }

  const metadata: AndroidDeviceSystemMetadata = {}
  const image = config.match(/^image\.sysdir\.1\s*=\s*(.+)$/m)?.[1]?.trim()
  const apiLevel = image?.match(/(?:^|[/\\])android-([^/\\]+)[/\\]/)?.[1]
  if (apiLevel) {
    metadata.apiLevel = apiLevel
  }
  const lcdWidth = Number(config.match(/^hw\.lcd\.width\s*=\s*(\d+)$/m)?.[1])
  const lcdHeight = Number(config.match(/^hw\.lcd\.height\s*=\s*(\d+)$/m)?.[1])
  if (Number.isFinite(lcdWidth) && lcdWidth > 0 && Number.isFinite(lcdHeight) && lcdHeight > 0) {
    metadata.resolution = { width: lcdWidth, height: lcdHeight }
  }
  return metadata
}
