/** Translate Chat Completions stream events into the Harness stream protocol. */

import { LlmError, ToolCallId } from '@dsh-mini/llm'
import type { FinishReason, StreamChunk, TextBlock, ToolCallBlock, ReasoningBlock, TokenUsage } from '@dsh-mini/llm'
import { DONE, object } from './sse.ts'
import type { SeedEvent } from './sse.ts'

type EmittedBlock = TextBlock | ReasoningBlock | ToolCallBlock

interface BlockState<T extends EmittedBlock> {
  index: number
  content: T
  json: string
}

const CONTENT_FILTER_NOTICE = '[提示] 当前模型的安全策略拦截了本次回答（可能涉及敏感词），请修改问题或切换模型。'

function malformed(detail: string): never {
  throw new LlmError(`Chat Completions stream: ${detail}`, 'MALFORMED_RESPONSE')
}

function count(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${name}`)
  return value as number
}

function optionalCount(value: unknown, name: string): number | undefined {
  return value === undefined || value === null ? undefined : count(value, name)
}

function stringField(value: unknown, name: string): string {
  if (typeof value !== 'string') return malformed(`${name} must be a string`)
  return value
}

function indexField(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${name}`)
  return value as number
}

function usageOf(raw: unknown): TokenUsage {
  const fields = object(raw)
  const prompt = count(fields.prompt_tokens, 'prompt_tokens')
  const completion = count(fields.completion_tokens, 'completion_tokens')
  const total = optionalCount(fields.total_tokens, 'total_tokens')
  const promptDetails = fields.prompt_tokens_details === undefined || fields.prompt_tokens_details === null
    ? undefined
    : object(fields.prompt_tokens_details)
  const cached = optionalCount(promptDetails?.cached_tokens, 'prompt_tokens_details.cached_tokens') ?? 0
  if (cached > prompt) return malformed('cached tokens exceed prompt tokens')
  const completionDetails = fields.completion_tokens_details === undefined || fields.completion_tokens_details === null
    ? undefined
    : object(fields.completion_tokens_details)
  const reasoning = optionalCount(completionDetails?.reasoning_tokens, 'completion_tokens_details.reasoning_tokens')
  return {
    // Provider prompt counts include cache hits; the harness keeps them disjoint.
    inputTokens: prompt - cached,
    outputTokens: completion,
    ...total === undefined ? {} : { totalTokens: total },
    ...cached === 0 ? {} : { cacheReadTokens: cached },
    ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
  }
}

function stopReason(raw: unknown, label: string): FinishReason {
  switch (raw) {
    case 'stop': return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'tool_calls': case 'function_call': return { kind: 'tool-calls' }
    case 'content_filter': case 'sensitive':
      return { kind: 'content-filter', failure: { message: CONTENT_FILTER_NOTICE, code: 'CONTENT_FILTER' } }
    default:
      if (typeof raw === 'string') {
        return { kind: 'error', failure: { message: `${label} stopped with ${raw}`, code: 'UNKNOWN_FINISH_REASON' } }
      }
      return malformed('invalid finish reason')
  }
}

interface EmbeddedToolCall {
  index: number
  id: string
  name: string
  arguments: string
}

const EMBEDDED_START = /^\{\s*"(?:index|finish_reason|tool_calls|choices|id|delta)"\s*:/u

/**
 * GLM-Z1 sometimes serializes a complete choice object into `delta.content`
 * instead of filling `delta.tool_calls`. Recover those calls so the agent
 * executes them and the wire JSON never reaches the transcript. Only a
 * content chunk that consists solely of the payload (plus a stray `>`) is
 * treated this way, so JSON shown inside a normal answer is never executed.
 */
function embeddedToolCalls(
  content: string,
): { text: string; calls: EmbeddedToolCall[] } | undefined {
  let cursor = 0
  while (cursor < content.length) {
    const start = content.indexOf('{', cursor)
    if (start < 0) return undefined
    if (!EMBEDDED_START.test(content.slice(start, start + 40))) {
      cursor = start + 1
      continue
    }
    const end = objectEnd(content, start)
    if (end < 0) return undefined
    const calls = embeddedCalls(content.slice(start, end + 1))
    const visible = content.slice(0, start) + content.slice(end + 1)
    if (calls !== undefined && /^[\s>]*$/u.test(visible)) {
      return { text: '', calls }
    }
    cursor = end + 1
  }
  return undefined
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

function embeddedCalls(candidate: string): EmbeddedToolCall[] | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(candidate)
  } catch {
    return undefined
  }
  if (!isObject(parsed) || parsed.finish_reason !== 'tool_calls') return undefined
  const container = isObject(parsed.delta) ? parsed.delta : isObject(parsed.message) ? parsed.message : parsed
  const rawCalls = container.tool_calls
  if (!Array.isArray(rawCalls) || rawCalls.length === 0) return undefined
  const calls: EmbeddedToolCall[] = []
  for (let position = 0; position < rawCalls.length; position++) {
    const rawCall = rawCalls[position]
    if (!isObject(rawCall) || !isObject(rawCall.function)) return undefined
    const id = typeof rawCall.id === 'string' ? rawCall.id : ''
    const name = typeof rawCall.function.name === 'string' ? rawCall.function.name : ''
    if (id.length === 0 || name.length === 0) return undefined
    const index = Number.isSafeInteger(rawCall.index) && (rawCall.index as number) >= 0
      ? rawCall.index as number
      : position
    calls.push({
      index,
      id,
      name,
      arguments: typeof rawCall.function.arguments === 'string' ? rawCall.function.arguments : '',
    })
  }
  return calls
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const THINK_OPEN = /<(?:think|thinking|reasoning)(?:\s[^>]*)?>/iu
const THINK_CLOSE = /<\/(?:think|thinking|reasoning)\s*>/iu

/** Partial-tag prefixes that must stay buffered until the next chunk decides. */
const TAG_PREFIXES = new Set<string>(['<', '</'])
for (const name of ['think', 'thinking', 'reasoning']) {
  for (let end = 1; end <= name.length; end++) {
    TAG_PREFIXES.add(`<${name.slice(0, end)}`)
    TAG_PREFIXES.add(`</${name.slice(0, end)}`)
  }
  TAG_PREFIXES.add(`<${name} `)
  TAG_PREFIXES.add(`</${name} `)
}
const MAX_TAG_PREFIX = 12

function partialTagLength(text: string): number {
  for (let length = Math.min(text.length, MAX_TAG_PREFIX); length > 0; length--) {
    const suffix = text.slice(-length).toLowerCase()
    if (suffix.startsWith('<') && TAG_PREFIXES.has(suffix)) return length
  }
  return 0
}

interface InlinePart {
  readonly type: 'text' | 'reasoning'
  readonly text: string
}

/**
 * Split inline `<think>` (also `<thinking>` / `<reasoning>`) sections from the
 * answer channel. GLM-Z1 emits its reasoning this way, and a tag may be split
 * across SSE chunks: hold back only a trailing partial tag so ordinary text and
 * embedded tool-call JSON still stream through in one piece.
 */
class InlineThinkSplitter {
  private buffer = ''
  private mode: 'text' | 'reasoning' = 'text';

  *push(content: string): Generator<InlinePart> {
    this.buffer += content
    for (;;) {
      const pattern = this.mode === 'text' ? THINK_OPEN : THINK_CLOSE
      const match = pattern.exec(this.buffer)
      if (match !== null) {
        if (match.index > 0) yield { type: this.mode, text: this.buffer.slice(0, match.index) }
        this.buffer = this.buffer.slice(match.index + match[0].length)
        this.mode = this.mode === 'text' ? 'reasoning' : 'text'
        continue
      }
      const emit = this.buffer.length - partialTagLength(this.buffer)
      if (emit <= 0) return
      yield { type: this.mode, text: this.buffer.slice(0, emit) }
      this.buffer = this.buffer.slice(emit)
      return
    }
  }

  flush(): InlinePart | undefined {
    if (this.buffer.length === 0) return undefined
    const part = { type: this.mode, text: this.buffer }
    this.buffer = ''
    return part
  }
}

/**
 * Translate decoded provider events into the Harness stream protocol.
 * @param events - framed, decoded provider events in arrival order.
 * @param label - provider display name used in diagnostics.
 * @returns blocks, one final usage value when disclosed, and exactly one terminal finish.
 */
export async function* translate(
  events: AsyncIterable<SeedEvent>,
  label = 'Chat Completions',
): AsyncGenerator<StreamChunk> {
  const blocks: BlockState<EmittedBlock>[] = []
  const toolBlocks = new Map<number, BlockState<ToolCallBlock>>()
  let textBlock: BlockState<TextBlock> | undefined
  let reasoningBlock: BlockState<ReasoningBlock> | undefined
  let nextIndex = 0
  let finish: FinishReason | undefined
  let finishReason: unknown
  let usage: TokenUsage | undefined

  const open = <T extends EmittedBlock>(content: T): BlockState<T> => {
    const block = { index: nextIndex++, content, json: '' }
    blocks.push(block)
    return block
  }

  const appendReasoning = (text: string): StreamChunk[] => {
    if (reasoningBlock === undefined) {
      reasoningBlock = open({ type: 'reasoning', text })
      return [
        { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: reasoningBlock.index, text },
      ]
    }
    reasoningBlock.content.text += text
    return [{ type: 'reasoning-delta', index: reasoningBlock.index, text }]
  }

  const appendText = (text: string): StreamChunk[] => {
    const embedded = embeddedToolCalls(text)
    if (embedded === undefined) {
      if (textBlock === undefined) {
        textBlock = open({ type: 'text', text })
        return [
          { type: 'block-start', index: textBlock.index, blockType: 'text' },
          { type: 'text-delta', index: textBlock.index, text },
        ]
      }
      textBlock.content.text += text
      return [{ type: 'text-delta', index: textBlock.index, text }]
    }
    const chunks: StreamChunk[] = []
    if (embedded.text.length > 0) {
      if (textBlock === undefined) {
        textBlock = open({ type: 'text', text: '' })
        chunks.push({ type: 'block-start', index: textBlock.index, blockType: 'text' })
      }
      textBlock.content.text += embedded.text
      chunks.push({ type: 'text-delta', index: textBlock.index, text: embedded.text })
    }
    for (const call of embedded.calls) {
      let block = toolBlocks.get(call.index)
      if (block === undefined) {
        block = open({ type: 'tool-call', id: ToolCallId(call.id), name: call.name, arguments: '' })
        toolBlocks.set(call.index, block)
        chunks.push({ type: 'block-start', index: block.index, blockType: 'tool-call' })
        chunks.push({ type: 'tool-call-delta', index: block.index, id: block.content.id, name: block.content.name, argumentsDelta: '' })
      } else {
        if (call.id !== block.content.id) return malformed(`tool call id changed mid-stream (${block.content.id} -> ${call.id})`)
        if (call.name !== block.content.name) return malformed(`tool name changed mid-stream (${block.content.name} -> ${call.name})`)
      }
      if (call.arguments.length > 0) {
        block.json += call.arguments
        chunks.push({ type: 'tool-call-delta', index: block.index, id: block.content.id, argumentsDelta: call.arguments })
      }
    }
    return chunks
  }

  const emitPart = (part: InlinePart): StreamChunk[] =>
    part.type === 'reasoning' ? appendReasoning(part.text) : appendText(part.text)

  const inline = new InlineThinkSplitter()

  for await (const event of events) {
    if (event === DONE) break
    if (event.usage !== undefined && event.usage !== null) usage = usageOf(event.usage)
    const choices = event.choices
    if (choices === undefined || choices === null) continue
    if (!Array.isArray(choices)) return malformed('choices must be an array')
    const first = choices[0]
    if (first === undefined) continue
    const choice = object(first)
    const delta = choice.delta === undefined || choice.delta === null ? undefined : object(choice.delta)
    if (delta !== undefined) {
      const reasoning = typeof delta.reasoning_content === 'string'
        ? delta.reasoning_content
        : typeof delta.reasoning === 'string' ? delta.reasoning : undefined
      if (reasoning !== undefined && reasoning.length > 0) {
        for (const chunk of appendReasoning(reasoning)) yield chunk
      }
      const content = delta.content
      if (content !== undefined && content !== null) {
        if (typeof content !== 'string') return malformed('delta.content must be a string')
        if (content.length > 0) {
          for (const part of inline.push(content)) {
            for (const chunk of emitPart(part)) yield chunk
          }
        }
      }
      if (delta.tool_calls !== undefined && delta.tool_calls !== null) {
        if (!Array.isArray(delta.tool_calls)) return malformed('delta.tool_calls must be an array')
        for (const rawCall of delta.tool_calls) {
          const call = object(rawCall)
          const toolIndex = indexField(call.index, 'tool call index')
          const fn = call.function === undefined || call.function === null ? undefined : object(call.function)
          const id = call.id === undefined ? undefined : stringField(call.id, 'tool call id')
          const name = fn?.name === undefined ? undefined : stringField(fn.name, 'tool name')
          const args = fn?.arguments === undefined ? undefined : stringField(fn.arguments, 'tool arguments')
          let block = toolBlocks.get(toolIndex)
          if (block === undefined) {
            if (id === undefined || id.length === 0 || name === undefined || name.length === 0) {
              return malformed('tool call must start with an id and name')
            }
            block = open({ type: 'tool-call', id: ToolCallId(id), name, arguments: '' })
            toolBlocks.set(toolIndex, block)
            yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: block.index, id: block.content.id, name, argumentsDelta: '' }
          } else {
            // Compatible gateways repeat empty id/name fields on continuation deltas.
            if (id !== undefined && id !== '' && id !== block.content.id) return malformed(`tool call id changed mid-stream (${block.content.id} -> ${id})`)
            if (name !== undefined && name !== '' && name !== block.content.name) return malformed(`tool name changed mid-stream (${block.content.name} -> ${name})`)
          }
          if (args !== undefined && args.length > 0) {
            block.json += args
            yield { type: 'tool-call-delta', index: block.index, id: block.content.id, argumentsDelta: args }
          }
        }
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null && choice.finish_reason !== '') {
      // Some OpenAI-compatible providers repeat the same finish reason on the usage chunk.
      if (finish === undefined) {
        finish = stopReason(choice.finish_reason, label)
        finishReason = choice.finish_reason
      } else if (choice.finish_reason !== finishReason) {
        return malformed(`duplicate finish reason (${String(finishReason)} -> ${String(choice.finish_reason)})`)
      }
    }
  }

  const tail = inline.flush()
  if (tail !== undefined) {
    for (const chunk of emitPart(tail)) yield chunk
  }
  if (finish === undefined) throw new LlmError(`${label} stream ended without a finish reason`, 'STREAM_CLOSED')
  if (blocks.length === 0 && finish.kind === 'stop') throw new LlmError(`${label} returned no content`, 'EMPTY_RESPONSE')
  for (const block of blocks) {
    if (block.content.type === 'tool-call') {
      block.content.arguments = block.json.length === 0 ? '{}' : block.json
      // Truncated arguments are already marked by the finish reason; other outcomes must be valid JSON.
      if (finish.kind !== 'max-tokens' && finish.kind !== 'content-filter' && finish.kind !== 'error' && finish.kind !== 'aborted') {
        try { object(JSON.parse(block.content.arguments)) } catch (_invalidToolJson) {
          return malformed('tool input is invalid JSON')
        }
      }
    }
    yield { type: 'block-end', index: block.index, block: { ...block.content } }
  }
  if (usage !== undefined) {
    usage.totalTokens ??= usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    yield { type: 'usage', usage }
  }
  yield { type: 'finish', reason: finish }
}
