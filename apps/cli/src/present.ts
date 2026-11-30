/** Presentation helpers: think-tag filtering and compact tool-call labels. @module */

const OPEN_TAG = /<(think|thinking|reasoning)(?:\s[^>]*)?>/i
const CLOSE_TAG = /<\/(think|thinking|reasoning)\s*>/i

/** Text split into visible answer and reasoning content. */
export interface ThinkSplit {
  text: string
  reasoning: string
}

/**
 * Streaming filter that moves `<think>...</think>` (and the common
 * `<thinking>` / `<reasoning>` variants) out of the answer channel.
 * Partial tags are held until the next delta, so a tag split across SSE
 * chunks is still recognized.
 */
export class ThinkTagFilter {
  private buffer = ''
  private inThink = false

  reset(): void {
    this.buffer = ''
    this.inThink = false
  }

  push(delta: string): ThinkSplit {
    this.buffer += delta
    return this.drain(false)
  }

  flush(): ThinkSplit {
    return this.drain(true)
  }

  private drain(final: boolean): ThinkSplit {
    let text = ''
    let reasoning = ''
    while (this.buffer.length > 0) {
      const match = (this.inThink ? CLOSE_TAG : OPEN_TAG).exec(this.buffer)
      if (match !== null) {
        const chunk = this.buffer.slice(0, match.index)
        if (this.inThink) reasoning += chunk
        else text += chunk
        this.buffer = this.buffer.slice(match.index + match[0].length)
        this.inThink = !this.inThink
        continue
      }
      if (final) {
        if (this.inThink) reasoning += this.buffer
        else text += this.buffer
        this.buffer = ''
        break
      }
      const hold = partialTagStart(this.buffer, this.inThink)
      const chunk = this.buffer.slice(0, hold)
      if (this.inThink) reasoning += chunk
      else text += chunk
      this.buffer = this.buffer.slice(hold)
      break
    }
    return { text, reasoning }
  }
}

/** Split a complete message, including tags that never close. */
export function splitThink(text: string): ThinkSplit {
  const filter = new ThinkTagFilter()
  const first = filter.push(text)
  const last = filter.flush()
  return {
    text: stripToolPayloads(first.text + last.text),
    reasoning: stripToolPayloads(first.reasoning + last.reasoning),
  }
}

/**
 * Filler openers the model's chain-of-thought habitually emits
 * (“好的，用户…”、“好的，我现在需要…”). Applied at the rendering layer only;
 * the model's context keeps the original text.
 */
const REASONING_FILLER = /^\s*好的[，,、\s]*(?:用户|我)[^。！？!?\n]{0,80}[。！？!?\n]/u

/** Strip the filler opener from a complete reasoning text. */
export function stripReasoningFiller(text: string): string {
  return text.replace(REASONING_FILLER, '')
}

/**
 * Streaming variant of {@link stripReasoningFiller}: holds the first clause
 * until it is decidable, so a filler opener split across deltas is still
 * stripped. Everything after the first clause passes through untouched.
 */
export class ReasoningPrefixFilter {
  private buffer = ''
  private decided = false

  reset(): void {
    this.buffer = ''
    this.decided = false
  }

  push(delta: string): string {
    if (this.decided) return delta
    this.buffer += delta
    const end = firstClauseEnd(this.buffer)
    if (end < 0) {
      if (this.buffer.length <= FILLER_MAX_HOLD) return ''
      this.decided = true
    } else {
      this.decided = true
    }
    const output = stripReasoningFiller(this.buffer)
    this.buffer = ''
    return output
  }

  /** Release anything still held; called when a reasoning block closes. */
  flush(): string {
    if (this.decided) return ''
    this.decided = true
    const output = stripReasoningFiller(this.buffer)
    this.buffer = ''
    return output
  }
}

/** Beyond this length without a clause terminator the opener can no longer match. */
const FILLER_MAX_HOLD = 120

/** Index just past the first clause terminator, or -1 while still inside it. */
function firstClauseEnd(text: string): number {
  for (let index = 0; index < text.length; index++) {
    if ('。！？!?\n'.includes(text[index]!)) return index + 1
  }
  return -1
}

/**
 * Remove provider wire payloads that some models serialize into the content
 * channel. GLM-Z1, for example, may emit a complete `choices[0]` object
 * containing `finish_reason: "tool_calls"` and `tool_calls: [...]`.
 * Complete JSON is checked structurally; an unfinished candidate is held
 * back rather than rendering half of it.
 */
export function stripToolPayloads(text: string): string {
  let output = ''
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf('{', cursor)
    if (start < 0) return output + text.slice(cursor)
    output += text.slice(cursor, start)
    if (!payloadStart(text, start)) {
      output += '{'
      cursor = start + 1
      continue
    }
    const end = objectEnd(text, start)
    if (end < 0) {
      // Hold an unfinished payload instead of rendering the first half of it.
      return output
    }
    const candidate = text.slice(start, end + 1)
    if (!isToolPayload(candidate)) output += candidate
    cursor = end + 1
  }
  return output
}

/** `web-search(query="…")` style label; never exposes raw JSON. */
export function formatToolCall(name: string, rawArguments: string): string {
  const args = parseArguments(rawArguments)
  if (args === undefined) return `${name}()`
  const inner = formatArguments(name, args)
  return inner.length > 0 ? `${name}(${inner})` : `${name}()`
}

/** Character count of a tool result's text blocks. */
export function toolResultChars(content: readonly { type: string; text?: string }[]): number {
  return content.reduce((total, block) => total + (block.type === 'text' ? block.text?.length ?? 0 : 0), 0)
}

/** One-decimal seconds for the status bar, e.g. `2.6s`. */
export function formatElapsed(milliseconds: number): string {
  return `${Math.max(0, milliseconds / 1000).toFixed(1)}s`
}

const PAYLOAD_START = /^\{\s*"(?:index|finish_reason|tool_calls|choices|id|delta)"\s*:/u
const TOOL_PAYLOAD_TEXT = /"(?:finish_reason|tool_calls)"\s*:/u

function payloadStart(text: string, start: number): boolean {
  return PAYLOAD_START.test(text.slice(start, start + 40))
}

function objectEnd(text: string, start: number): number {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index++) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{') depth++
    else if (char === '}') {
      depth--
      if (depth === 0) return index
    }
  }
  return -1
}

function isToolPayload(candidate: string): boolean {
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return isToolPayloadText(candidate)
  }
  return hasToolPayload(parsed, 0)
}

function hasToolPayload(value: unknown, depth: number): boolean {
  if (depth > 3 || typeof value !== 'object' || value === null) return false
  if (Array.isArray(value)) return value.some(item => hasToolPayload(item, depth + 1))
  const record = value as Record<string, unknown>
  if (record.finish_reason === 'tool_calls') return true
  if (Array.isArray(record.tool_calls)) return true
  return hasToolPayload(record.delta, depth + 1)
    || hasToolPayload(record.message, depth + 1)
    || hasToolPayload(record.choices, depth + 1)
}

function isToolPayloadText(text: string): boolean {
  return TOOL_PAYLOAD_TEXT.test(text)
}

function partialTagStart(buffer: string, closing: boolean): number {
  const markers = closing
    ? ['</think', '</thinking', '</reasoning']
    : ['<think', '<thinking', '<reasoning']
  for (let index = buffer.indexOf('<'); index >= 0; index = buffer.indexOf('<', index + 1)) {
    if (isPartialTag(buffer.slice(index), markers)) return index
  }
  return buffer.length
}

function isPartialTag(tail: string, markers: readonly string[]): boolean {
  const lower = tail.toLowerCase()
  return markers.some(marker =>
    marker.startsWith(lower)
    || (lower.startsWith(marker) && !lower.includes('>') && /\s/u.test(lower[marker.length] ?? '')),
  )
}

function parseArguments(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function formatArguments(name: string, args: Record<string, unknown>): string {
  const queries = args.queries
  if (name === 'web-search') {
    if (typeof queries === 'string') return `query=${quote(queries)}`
    if (Array.isArray(queries)) {
      const values = queries.filter((value): value is string => typeof value === 'string')
      if (values.length === 1) return `query=${quote(values[0]!)}`
      if (values.length > 1) {
        const shown = values.slice(0, 3).map(quote).join(', ')
        return `queries=[${shown}${values.length > 3 ? ', …' : ''}]`
      }
    }
  }
  if (name === 'web-fetch' && typeof args.url === 'string') return `url=${quote(args.url)}`
  const path = args.path ?? args.file_path ?? args.filePath
  if (typeof path === 'string' && (name === 'read' || name === 'write' || name === 'edit')) {
    return `path=${quote(path)}`
  }
  const parts: string[] = []
  for (const [key, value] of Object.entries(args)) {
    if (parts.length === 3) {
      parts.push('…')
      break
    }
    const rendered = renderValue(value)
    if (rendered !== undefined) parts.push(`${key}=${rendered}`)
  }
  return parts.join(', ')
}

function renderValue(value: unknown): string | undefined {
  if (typeof value === 'string') return quote(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value === null) return 'null'
  if (Array.isArray(value)) {
    const shown = value.slice(0, 3).map(item => {
      if (typeof item === 'string') return quote(item)
      if (typeof item === 'number' || typeof item === 'boolean') return String(item)
      return '…'
    })
    return `[${shown.join(', ')}${value.length > 3 ? ', …' : ''}]`
  }
  if (typeof value === 'object') return '{…}'
  return undefined
}

function quote(value: string): string {
  return `"${shorten(value.replace(/\s+/gu, ' ').trim(), 48).replace(/"/gu, '\\"')}"`
}

function shorten(value: string, max: number): string {
  const chars = [...value]
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join('')}…`
}
