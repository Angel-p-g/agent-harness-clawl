/** Display-width-aware text helpers for the TUI. @module */

const WIDE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x1100, 0x115f], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf],
  [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd],
]

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]/g

/** Strip SGR and cursor sequences before measuring. */
export function stripAnsi(value: string): string {
  return value.replace(ANSI, '')
}

function codePointWidth(code: number): number {
  if (code === 0x200d || (code >= 0x0300 && code <= 0x036f) || (code >= 0xfe00 && code <= 0xfe0f)) return 0
  for (const [start, end] of WIDE_RANGES) {
    if (code >= start && code <= end) return 2
  }
  return 1
}

/** Terminal columns occupied by one string. */
export function displayWidth(value: string): number {
  let width = 0
  for (const char of stripAnsi(value)) width += codePointWidth(char.codePointAt(0)!)
  return width
}

/** Truncate to a column budget, appending an ellipsis when content was dropped. */
export function truncate(value: string, width: number): string {
  if (width <= 0) return ''
  if (displayWidth(value) <= width) return value
  const escape = /^\x1b\[[0-9;?]*[ -/]*[@-~]/
  let result = ''
  let used = 0
  let index = 0
  while (index < value.length) {
    const sequence = escape.exec(value.slice(index))?.[0]
    if (sequence !== undefined) {
      result += sequence
      index += sequence.length
      continue
    }
    const char = String.fromCodePoint(value.codePointAt(index)!)
    index += char.length
    const next = codePointWidth(char.codePointAt(0)!)
    if (used + next > width - 1) break
    result += char
    used += next
  }
  return `${result}\x1b[0m…`
}

/** Wrap plain text at a column budget without splitting wide characters. */
export function wrapText(value: string, width: number, firstPrefix = '', restPrefix = ''): string[] {
  const prefix = firstPrefix
  const lines: string[] = []
  let current = prefix
  let used = displayWidth(prefix)
  const limit = Math.max(1, width)
  const push = (): void => {
    lines.push(current)
    current = restPrefix
    used = displayWidth(restPrefix)
  }
  for (const char of value) {
    if (char === '\n') {
      push()
      continue
    }
    const next = codePointWidth(char.codePointAt(0)!)
    if (used + next > limit) push()
    if (current === restPrefix && char === ' ') continue
    current += char
    used += next
  }
  lines.push(current)
  return lines
}

/** One-line compact JSON for tool arguments. */
export function compactJson(value: unknown): string {
  if (typeof value !== 'string') return JSON.stringify(value)
  try {
    const parsed: unknown = JSON.parse(value)
    return JSON.stringify(parsed).replace(/,"/g, ', "').replace(/":/g, '": ')
  } catch {
    return value
  }
}

/** Human duration: `388 ms`, `1.2 s`, `1m 02s`. */
export function formatDuration(milliseconds: number): string {
  if (milliseconds < 1000) return `${Math.max(0, Math.round(milliseconds))} ms`
  if (milliseconds < 60_000) return `${(milliseconds / 1000).toFixed(1)} s`
  const seconds = Math.round(milliseconds / 1000)
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`
}

/** Pad a styled string with spaces to exactly `width` display columns. */
export function padTo(value: string, width: number): string {
  const padding = width - displayWidth(value)
  return padding > 0 ? value + ' '.repeat(padding) : value
}
