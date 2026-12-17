import { execFile } from 'node:child_process'
import { AndroidEmulatorError } from './errors'

export type AndroidCommandResult = {
  stdout: string
  stderr: string
  code: number
}

export type AndroidBinaryCommandResult = {
  stdout: Buffer
  stderr: string
  code: number
}

export type AndroidCommandOptions = {
  timeoutMs?: number
  maxBufferBytes?: number
}

/** Nonzero exits resolve as data; callers must inspect `code` (or use `ensureAdbOk`). */
export type AndroidCommandRunner = (
  binary: string,
  args: readonly string[],
  options?: AndroidCommandOptions
) => Promise<AndroidCommandResult>

/** Binary variant returning raw stdout Buffer (used for `adb exec-out screencap -p`). */
export type AndroidBinaryCommandRunner = (
  binary: string,
  args: readonly string[],
  options?: AndroidCommandOptions
) => Promise<AndroidBinaryCommandResult>

const DEFAULT_TIMEOUT_MS = 60_000
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024

/** POSIX sh single-quoting: each `'` closes the quote, is escaped, and reopens it (`'\''`). */
export function quotePosixShell(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export const execFileAndroidCommandRunner: AndroidCommandRunner = (
  binary,
  args,
  options
): Promise<AndroidCommandResult> => {
  const timeout = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBuffer = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  return new Promise((resolve) => {
    execFile(
      binary,
      [...args],
      {
        encoding: 'utf8',
        timeout: timeout > 0 ? timeout : undefined,
        maxBuffer,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code: 0 })
          return
        }
        const err = error as { code?: number | string; message?: string }
        const rawCode = typeof err.code === 'number' ? err.code : 1
        const fallbackStderr = stderr || err.message || 'unknown error'
        resolve({
          stdout: stdout ?? '',
          stderr: fallbackStderr,
          code: rawCode === 0 ? 1 : rawCode
        })
      }
    )
  })
}

export const execFileAndroidBinaryCommandRunner: AndroidBinaryCommandRunner = (
  binary,
  args,
  options
): Promise<AndroidBinaryCommandResult> => {
  const timeout = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBuffer = options?.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES
  return new Promise((resolve) => {
    execFile(
      binary,
      [...args],
      {
        encoding: 'buffer',
        timeout: timeout > 0 ? timeout : undefined,
        maxBuffer,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const outBuf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout ?? '')
        const errStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? '')
        if (!error) {
          resolve({ stdout: outBuf, stderr: errStr, code: 0 })
          return
        }
        const err = error as { code?: number | string; message?: string }
        const rawCode = typeof err.code === 'number' ? err.code : 1
        resolve({
          stdout: outBuf,
          stderr: errStr || err.message || 'unknown error',
          code: rawCode === 0 ? 1 : rawCode
        })
      }
    )
  })
}

/**
 * Validates that an ADB command succeeded. Since `AndroidCommandRunner` resolves
 * non-zero exits as data, callers must check with this helper.
 */
export function ensureAdbOk(
  result: AndroidCommandResult,
  label: string,
  options?: { checkErrorOutput?: boolean }
): AndroidCommandResult {
  if (result.code !== 0) {
    throw new AndroidEmulatorError(
      'emulator_error',
      `${label} failed: ${(result.stderr || result.stdout).trim() || 'unknown error'}`
    )
  }
  if (options?.checkErrorOutput) {
    const failure = `${result.stdout}\n${result.stderr}`.match(/^\s*ERROR:.*$/im)?.[0]
    if (failure) {
      throw new AndroidEmulatorError('emulator_error', `${label} failed: ${failure.trim()}`)
    }
  }
  return result
}
