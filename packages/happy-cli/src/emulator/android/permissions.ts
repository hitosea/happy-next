import { AndroidEmulatorError } from './errors'
import type { AndroidPermissionOp } from './types'

export function permissionArgs(
  serial: string,
  op: AndroidPermissionOp,
  packageName: string,
  permission?: string
): string[] {
  const base = ['-s', serial, 'shell', 'pm']
  // `pm reset-permissions` is global on Android and rejects a package argument.
  if (op === 'reset') {
    return [...base, 'reset-permissions']
  }
  if (!permission || permission.trim() === '') {
    throw new AndroidEmulatorError('emulator_error', `pm ${op} requires a permission name`)
  }
  return [...base, op, packageName, permission]
}
