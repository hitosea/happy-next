import { spawn } from 'node:child_process'
import type { ProcessRunOptions, ProcessRunResult, ProcessRunner } from './types'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 10 * 1024 * 1024

/**
 * Ensures UTF-8 locale variables are present so `xcrun simctl pbcopy` / `pbpaste`
 * do not fall back to Mac Roman when spawned from a non-interactive daemon.
 */
export function utf8LocaleEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...baseEnv }
    if (!env.LANG || !env.LANG.toUpperCase().includes('UTF')) {
        env.LANG = 'en_US.UTF-8'
    }
    if (!env.LC_CTYPE || !env.LC_CTYPE.toUpperCase().includes('UTF')) {
        env.LC_CTYPE = 'en_US.UTF-8'
    }
    return env
}

/**
 * Runs a child process without a shell, enforcing timeout and output byte limits.
 */
export const defaultProcessRunner: ProcessRunner = (
    options: ProcessRunOptions
): Promise<ProcessRunResult> => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

    return new Promise((resolve, reject) => {
        let child
        try {
            child = spawn(options.program, options.args, {
                env: options.env ?? process.env,
                stdio: ['pipe', 'pipe', 'pipe'],
            })
        } catch (error) {
            reject(error)
            return
        }

        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let timedOut = false
        let settled = false

        const finish = (result: ProcessRunResult): void => {
            if (settled) {
                return
            }
            settled = true
            if (timer) {
                clearTimeout(timer)
            }
            resolve(result)
        }

        const fail = (error: Error): void => {
            if (settled) {
                return
            }
            settled = true
            if (timer) {
                clearTimeout(timer)
            }
            reject(error)
        }

        const timer =
            timeoutMs > 0
                ? setTimeout(() => {
                      timedOut = true
                      child.kill('SIGTERM')
                      setTimeout(() => {
                          if (!settled) {
                              child.kill('SIGKILL')
                          }
                      }, 1_000).unref()
                  }, timeoutMs)
                : null

        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdoutBytes >= maxOutputBytes) {
                return
            }
            const remaining = maxOutputBytes - stdoutBytes
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            stdoutChunks.push(slice)
            stdoutBytes += slice.length
        })

        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderrBytes >= maxOutputBytes) {
                return
            }
            const remaining = maxOutputBytes - stderrBytes
            const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
            stderrChunks.push(slice)
            stderrBytes += slice.length
        })

        child.on('error', (error: NodeJS.ErrnoException) => {
            fail(error)
        })

        child.on('close', (code, signal) => {
            finish({
                code,
                signal,
                stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
                stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
                timedOut,
            })
        })

        if (options.input !== undefined) {
            child.stdin?.end(options.input)
        } else {
            child.stdin?.end()
        }
    })
}
