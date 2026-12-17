import {
  installApkArgs,
  listPackagesArgs,
  monkeyLaunchArgs,
  parseLauncherActivity,
  parsePackageList,
  queryLauncherActivitiesArgs,
  startActivityArgs,
  startLauncherActivityArgs,
  terminateAppArgs,
  uninstallAppArgs
} from './appControl'
import {
  ensureAdbOk,
  quotePosixShell,
  type AndroidBinaryCommandRunner,
  type AndroidCommandRunner
} from './commandRunner'
import { AndroidEmulatorError } from './errors'
import { clearLogcatArgs, logcatArgs, parseLogcatLine } from './logcat'
import { permissionArgs } from './permissions'
import { sendScrcpyInOrder } from './scrcpyInputQueue'
import { SCRCPY_CLIPBOARD_TEXT_MAX_BYTES, encodeSetClipboard } from './scrcpyProtocol'
import type { ScrcpyControlTarget } from './scrcpySession'
import type { AndroidSdkPaths } from './sdkDiscovery'
import type {
  AndroidAxNode,
  AndroidCrashReport,
  AndroidCrashSummary,
  AndroidGetCrashReportOptions,
  AndroidInstallAppOptions,
  AndroidListAppsOptions,
  AndroidListCrashReportsOptions,
  AndroidLogcatEntry,
  AndroidLogcatOptions,
  AndroidPermissionOp,
  AndroidUninstallAppOptions
} from './types'
import { parseUiAutomatorXml } from './uiautomatorTree'

const UIAUTOMATOR_DUMP_PATH = '/sdcard/window_dump.xml'
const LAUNCHER_QUERY_TIMEOUT_MS = 10_000
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

export async function captureAndroidScreenshot(
  binaryRunner: AndroidBinaryCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string
): Promise<Buffer> {
  const result = await binaryRunner(sdk.adb, ['-s', serial, 'exec-out', 'screencap', '-p'])
  if (result.code !== 0) {
    throw new AndroidEmulatorError(
      'emulator_error',
      `adb screencap failed: ${result.stderr.trim() || 'unknown error'}`
    )
  }
  if (result.stdout.length < PNG_MAGIC.length || !result.stdout.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new AndroidEmulatorError(
      'emulator_error',
      'adb screencap did not return a valid PNG image.'
    )
  }
  return result.stdout
}

export async function dumpAndroidAccessibilityTree(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string
): Promise<AndroidAxNode> {
  // uiautomator reports idle/root failures with exit 0 and leaves any previous XML untouched.
  ensureAdbOk(
    await runner(sdk.adb, ['-s', serial, 'shell', 'uiautomator', 'dump', UIAUTOMATOR_DUMP_PATH]),
    'uiautomator dump',
    { checkErrorOutput: true }
  )
  const xml = ensureAdbOk(
    await runner(sdk.adb, ['-s', serial, 'shell', 'cat', UIAUTOMATOR_DUMP_PATH]),
    'read ui dump'
  )
  return parseUiAutomatorXml(xml.stdout)
}

export async function installAndroidApk(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  apkPath: string,
  options?: AndroidInstallAppOptions
): Promise<void> {
  const result = await runner(sdk.adb, installApkArgs(serial, apkPath, options))
  // adb install can exit 0 while printing "Failure [...]" to stdout.
  if (result.code !== 0 || /Failure|Error/i.test(`${result.stdout}${result.stderr}`)) {
    throw new AndroidEmulatorError(
      'emulator_error',
      `adb install failed: ${(result.stderr || result.stdout).trim() || 'unknown error'}`
    )
  }
}

export async function launchAndroidApp(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  packageName: string,
  activity?: string
): Promise<void> {
  const args =
    activity && activity.trim() !== ''
      ? startActivityArgs(serial, `${packageName}/${activity}`)
      : await launcherLaunchArgs(runner, sdk, serial, packageName)
  ensureAdbOk(await runner(sdk.adb, args), 'adb launch', { checkErrorOutput: true })
}

async function launcherLaunchArgs(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  packageName: string
): Promise<string[]> {
  const resolved = await runner(sdk.adb, queryLauncherActivitiesArgs(serial, packageName), {
    timeoutMs: LAUNCHER_QUERY_TIMEOUT_MS
  })
  const component = parseLauncherActivity(resolved.stdout, packageName)
  return component
    ? startLauncherActivityArgs(serial, component)
    : monkeyLaunchArgs(serial, packageName)
}

export async function terminateAndroidApp(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  packageName: string
): Promise<void> {
  ensureAdbOk(await runner(sdk.adb, terminateAppArgs(serial, packageName)), 'adb force-stop')
}

export async function uninstallAndroidApp(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  packageName: string,
  options?: AndroidUninstallAppOptions
): Promise<void> {
  const result = await runner(sdk.adb, uninstallAppArgs(serial, packageName, options))
  if (result.code !== 0 || /Failure|Error/i.test(`${result.stdout}${result.stderr}`)) {
    throw new AndroidEmulatorError(
      'emulator_error',
      `adb uninstall failed: ${(result.stderr || result.stdout).trim() || 'unknown error'}`
    )
  }
}

export async function listAndroidApps(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  options?: AndroidListAppsOptions
): Promise<string[]> {
  const result = ensureAdbOk(
    await runner(sdk.adb, listPackagesArgs(serial, options)),
    'adb list packages'
  )
  return parsePackageList(result.stdout)
}

export async function setAndroidPermission(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  op: AndroidPermissionOp,
  packageName: string,
  permission?: string
): Promise<void> {
  ensureAdbOk(
    await runner(sdk.adb, permissionArgs(serial, op, packageName, permission)),
    'adb permission'
  )
}

export async function openAndroidUrl(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  url: string
): Promise<void> {
  const trimmed = url.trim()
  if (!trimmed) {
    throw new AndroidEmulatorError('emulator_error', 'URL must not be empty')
  }
  ensureAdbOk(
    await runner(sdk.adb, [
      '-s',
      serial,
      'shell',
      'am',
      'start',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      quotePosixShell(trimmed)
    ]),
    'adb openUrl',
    { checkErrorOutput: true }
  )
}

export async function setAndroidClipboard(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  text: string,
  control: ScrcpyControlTarget | null,
  options?: { paste?: boolean }
): Promise<void> {
  if (control) {
    if (Buffer.byteLength(text, 'utf8') > SCRCPY_CLIPBOARD_TEXT_MAX_BYTES) {
      throw new AndroidEmulatorError(
        'emulator_unsupported',
        'Text is too long for a single Android clipboard message.'
      )
    }
    const ok = await sendScrcpyInOrder(control, () =>
      control.sendControl(encodeSetClipboard(text, options?.paste === true))
    )
    if (ok) {
      return
    }
  }
  const result = await runner(sdk.adb, [
    '-s',
    serial,
    'shell',
    'cmd',
    'clipboard',
    'set-text',
    quotePosixShell(text)
  ])
  if (result.code !== 0 || /unknown command|Can't find service|Exception/i.test(`${result.stdout}${result.stderr}`)) {
    throw new AndroidEmulatorError(
      'emulator_unsupported',
      'Setting Android clipboard without an active scrcpy session is not supported on this device.'
    )
  }
}

export async function getAndroidClipboard(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  control: ScrcpyControlTarget | null
): Promise<string> {
  const cached = control?.lastClipboardText?.()
  if (cached !== undefined && cached !== null) {
    return cached
  }
  const result = await runner(sdk.adb, ['-s', serial, 'shell', 'cmd', 'clipboard', 'get-text'])
  if (result.code !== 0 || /unknown command|Can't find service|Exception/i.test(`${result.stdout}${result.stderr}`)) {
    throw new AndroidEmulatorError(
      'emulator_unsupported',
      'Reading Android clipboard without an active scrcpy session is not supported on this device.'
    )
  }
  return result.stdout.replace(/\r?\n$/, '')
}

export async function captureAndroidLogcat(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  options?: AndroidLogcatOptions
): Promise<AndroidLogcatEntry[]> {
  const result = ensureAdbOk(
    await runner(sdk.adb, logcatArgs(serial, { ...options, dump: true })),
    'adb logcat'
  )
  return result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map(parseLogcatLine)
}

export async function clearAndroidLogcat(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string
): Promise<void> {
  ensureAdbOk(await runner(sdk.adb, clearLogcatArgs(serial)), 'adb logcat clear')
}

const DEFAULT_ANDROID_CRASH_LIMIT = 20
const DEFAULT_ANDROID_CRASH_MAX_BYTES = 128 * 1024
const ANDROID_CRASH_BANNER_RE = /^-{3,}\s*beginning of\b/i
const ANDROID_CRASH_START_RE = /FATAL EXCEPTION:|\*\*\*\s+\*\*\*\s+\*\*\*/
const ANDROID_LOGCAT_TIME_RE = /^(\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?|\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?)/
const ANDROID_JAVA_PROCESS_RE = /\bProcess:\s*([^\s,]+)/
const ANDROID_NATIVE_PROCESS_RE = />>>\s*([^\s<]+)\s*<<</
const ANDROID_LOGCAT_TAG_RE = /^(?:\d{2}-\d{2}|\d{4}-\d{2}-\d{2})\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?\s+[VDIWEFA]\/([^(\s:]+)/

type ParsedAndroidCrashBlock = {
  id: string
  processName: string
  timestamp?: string
  sizeBytes: number
  content: string
}

function sliceAndroidUtf8Buffer(buf: Buffer, maxBytes: number): { content: string; truncated: boolean } {
  const limit = Math.max(1, Math.floor(maxBytes))
  if (buf.length <= limit) {
    return { content: buf.toString('utf8'), truncated: false }
  }
  let end = limit
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1
  }
  if (end === 0) {
    end = limit
  }
  return {
    content: buf.subarray(0, end).toString('utf8'),
    truncated: true
  }
}

export function parseAndroidCrashLogcat(stdout: string): ParsedAndroidCrashBlock[] {
  const rawBlocks: string[][] = []
  let current: string[] = []

  const flush = (): void => {
    while (current.length > 0 && current[current.length - 1].trim() === '') {
      current.pop()
    }
    if (current.length > 0) {
      rawBlocks.push(current)
      current = []
    }
  }

  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed) {
      if (current.length > 0) {
        current.push(rawLine)
      }
      continue
    }
    if (ANDROID_CRASH_BANNER_RE.test(trimmed)) {
      flush()
      continue
    }
    if (ANDROID_CRASH_START_RE.test(rawLine)) {
      flush()
      current.push(rawLine)
      continue
    }
    current.push(rawLine)
  }
  flush()

  // Newest crash first, with stable 1-based IDs: crash-1 (newest), crash-2, ...
  const newestFirst = rawBlocks.reverse()
  return newestFirst.map((lines, index) => {
    const content = lines.join('\n')
    let timestamp: string | undefined
    let processName: string | undefined

    for (const line of lines) {
      if (!timestamp) {
        const tsMatch = ANDROID_LOGCAT_TIME_RE.exec(line.trim())
        if (tsMatch) {
          timestamp = tsMatch[1]
        }
      }
      const javaMatch = ANDROID_JAVA_PROCESS_RE.exec(line)
      if (javaMatch) {
        processName = javaMatch[1]
        break
      }
      const nativeMatch = ANDROID_NATIVE_PROCESS_RE.exec(line)
      if (nativeMatch) {
        processName = nativeMatch[1]
        break
      }
    }

    if (!processName) {
      const tagMatch = ANDROID_LOGCAT_TAG_RE.exec(lines[0]?.trim() ?? '')
      processName = tagMatch ? tagMatch[1].trim() : 'unknown'
    }

    return {
      id: `crash-${index + 1}`,
      processName: processName || 'unknown',
      ...(timestamp ? { timestamp } : {}),
      sizeBytes: Buffer.byteLength(content, 'utf8'),
      content
    }
  })
}

async function fetchAndroidCrashBlocks(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string
): Promise<ParsedAndroidCrashBlock[]> {
  const result = ensureAdbOk(
    await runner(sdk.adb, ['-s', serial, 'logcat', '-b', 'crash', '-d', '-v', 'time']),
    'adb logcat crash'
  )
  return parseAndroidCrashLogcat(result.stdout)
}

export async function listAndroidCrashReports(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  options: AndroidListCrashReportsOptions = {}
): Promise<AndroidCrashSummary[]> {
  let blocks = await fetchAndroidCrashBlocks(runner, sdk, serial)
  const filter = options.processName?.trim().toLowerCase()
  if (filter) {
    blocks = blocks.filter((block) => block.processName.toLowerCase().includes(filter))
  }
  const limit =
    typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_ANDROID_CRASH_LIMIT

  return blocks.slice(0, limit).map(({ id, processName, timestamp, sizeBytes }) => ({
    id,
    processName,
    ...(timestamp ? { timestamp } : {}),
    sizeBytes
  }))
}

export async function getAndroidCrashReport(
  runner: AndroidCommandRunner,
  sdk: AndroidSdkPaths,
  serial: string,
  crashId: string,
  options: AndroidGetCrashReportOptions = {}
): Promise<AndroidCrashReport> {
  const trimmedId = crashId.trim()
  if (!trimmedId) {
    throw new AndroidEmulatorError('emulator_error', 'crashId must not be empty.')
  }
  const blocks = await fetchAndroidCrashBlocks(runner, sdk, serial)
  const matched =
    trimmedId.toLowerCase() === 'latest'
      ? blocks[0]
      : blocks.find((block) => block.id === trimmedId)

  if (!matched) {
    throw new AndroidEmulatorError('emulator_error', `Android crash report "${trimmedId}" not found.`)
  }

  const maxBytes =
    typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : DEFAULT_ANDROID_CRASH_MAX_BYTES
  const { content, truncated } = sliceAndroidUtf8Buffer(Buffer.from(matched.content, 'utf8'), maxBytes)

  return {
    id: matched.id,
    processName: matched.processName,
    ...(matched.timestamp ? { timestamp: matched.timestamp } : {}),
    content,
    truncated
  }
}
