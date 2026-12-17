import type { AndroidLogcatEntry, AndroidLogcatOptions } from './types'

export function logcatArgs(
  serial: string,
  options?: AndroidLogcatOptions & { dump?: boolean }
): string[] {
  const args = ['-s', serial, 'logcat']
  if (options?.dump) {
    args.push('-d')
  }
  args.push('-v', 'threadtime')
  if (options?.lines !== undefined) {
    args.push('-t', String(options.lines))
  }
  // Filters must follow all logcat options.
  if (options?.filters) {
    args.push(...options.filters)
  }
  return args
}

export function clearLogcatArgs(serial: string): string[] {
  return ['-s', serial, 'logcat', '-c']
}

// Match only the first colon so colons inside log messages survive intact.
const LOGCAT_LINE =
  /^(\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\s+(\d+)\s+(\d+)\s+([A-Z])\s+([^:]+):(.*)$/

export function parseLogcatLine(line: string): AndroidLogcatEntry {
  const trimmed = line.trim()
  const match = LOGCAT_LINE.exec(trimmed)
  if (!match) {
    return { message: trimmed }
  }
  const [, timestamp, pid, tid, level, tag, message] = match
  return {
    timestamp,
    pid: Number(pid),
    tid: Number(tid),
    level,
    tag: tag.trim(),
    message: message.trim()
  }
}
