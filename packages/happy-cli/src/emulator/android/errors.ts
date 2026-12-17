export type AndroidEmulatorErrorCode =
  | 'emulator_sdk_missing'
  | 'emulator_device_not_found'
  | 'emulator_helper_failed'
  | 'emulator_unsupported'
  | 'emulator_timeout'
  | 'emulator_error'

/**
 * Stable coded error raised by the Android emulator & physical device backend.
 */
export class AndroidEmulatorError extends Error {
  readonly code: AndroidEmulatorErrorCode

  constructor(code: AndroidEmulatorErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.code = code
    this.name = 'AndroidEmulatorError'
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
