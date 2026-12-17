import { quotePosixShell } from './commandRunner'
import type {
  AndroidInstallAppOptions,
  AndroidListAppsOptions,
  AndroidUninstallAppOptions
} from './types'

const MAIN_ACTION = 'android.intent.action.MAIN'
const LAUNCHER_CATEGORY = 'android.intent.category.LAUNCHER'

export function installApkArgs(
  serial: string,
  apkPath: string,
  options?: AndroidInstallAppOptions
): string[] {
  const args = ['-s', serial, 'install']
  if (options?.reinstall) {
    args.push('-r')
  }
  if (options?.grantPermissions) {
    args.push('-g')
  }
  args.push(apkPath)
  return args
}

export function uninstallAppArgs(
  serial: string,
  packageName: string,
  options?: AndroidUninstallAppOptions
): string[] {
  const args = ['-s', serial, 'uninstall']
  if (options?.keepData) {
    args.push('-k')
  }
  args.push(packageName)
  return args
}

export function terminateAppArgs(serial: string, packageName: string): string[] {
  return ['-s', serial, 'shell', 'am', 'force-stop', quotePosixShell(packageName)]
}

export function listPackagesArgs(
  serial: string,
  options?: AndroidListAppsOptions
): string[] {
  const args = ['-s', serial, 'shell', 'pm', 'list', 'packages']
  if (options?.thirdPartyOnly) {
    args.push('-3')
  } else if (options?.systemOnly) {
    args.push('-s')
  }
  return args
}

export function parsePackageList(stdout: string): string[] {
  const packages: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.startsWith('package:')) {
      const pkg = line.slice('package:'.length).trim()
      if (pkg) {
        packages.push(pkg)
      }
    }
  }
  return packages.sort()
}

// Quoted: `adb shell` re-parses its args, so `$` in a nested class name would expand away.
export function startActivityArgs(serial: string, component: string): string[] {
  return ['-s', serial, 'shell', 'am', 'start', '-n', quotePosixShell(component)]
}

// Mirrors a launcher-icon tap so a running app resumes its task instead of stacking an activity.
export function startLauncherActivityArgs(serial: string, component: string): string[] {
  return [
    '-s',
    serial,
    'shell',
    'am',
    'start',
    '-a',
    MAIN_ACTION,
    '-c',
    LAUNCHER_CATEGORY,
    '--activity-reset-task-if-needed',
    '-n',
    quotePosixShell(component)
  ]
}

// query-activities avoids system chooser ambiguity when a package declares two launcher activities.
export function queryLauncherActivitiesArgs(serial: string, packageName: string): string[] {
  return [
    '-s',
    serial,
    'shell',
    'cmd',
    'package',
    'query-activities',
    '--brief',
    '-a',
    MAIN_ACTION,
    '-c',
    LAUNCHER_CATEGORY,
    quotePosixShell(packageName)
  ]
}

export function parseLauncherActivity(output: string, packageName: string): string | null {
  return (
    output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith(`${packageName}/`)) ?? null
  )
}

// Fallback only: monkey resets rotation, and `--pct-syskeys 0` avoids aborts on devices without system keys.
export function monkeyLaunchArgs(serial: string, packageName: string): string[] {
  return [
    '-s',
    serial,
    'shell',
    'monkey',
    '-p',
    quotePosixShell(packageName),
    '-c',
    LAUNCHER_CATEGORY,
    '--pct-syskeys',
    '0',
    '1'
  ]
}
