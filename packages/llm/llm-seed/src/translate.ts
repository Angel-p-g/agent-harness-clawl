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

function malformed(detail: string): never {
  throw new LlmError(`Doubao Seed stream: ${detail}`, 'MALFORMED_RESPONSE')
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

function stopReason(raw: unknown): FinishReason {
  switch (raw) {
    case 'stop': return { kind: 'stop' }
    case 'length': return { kind: 'max-tokens' }
    case 'tool_calls': case 'function_call': return { kind: 'tool-calls' }
    case 'content_filter':
      return { kind: 'error', failure: { message: 'Doubao Seed filtered the response', code: 'CONTENT_FILTER' } }
    default:
      if (typeof raw === 'string') {
        return { kind: 'error', failure: { message: `Doubao Seed stopped with ${raw}`, code: 'UNKNOWN_FINISH_REASON' } }
      }
      return malformed('invalid finish reason')
  }
}

/**
 * Translate decoded provider events into the Harness stream protocol.
 * @param events - framed, decoded provider events in arrival order.
 * @returns blocks, one final usage value when disclosed, and exactly one terminal finish.
 */
export async function* translate(events: AsyncIterable<SeedEvent>): AsyncGenerator<StreamChunk> {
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
        if (reasoningBlock === undefined) {
          reasoningBlock = open({ type: 'reasoning', text: '' })
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.content.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }
      const content = delta.content
      if (content !== undefined && content !== null) {
        if (typeof content !== 'string') return malformed('delta.content must be a string')
        if (content.length > 0) {
          if (textBlock === undefined) {
            textBlock = open({ type: 'text', text: '' })
            yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
          }
          textBlock.content.text += content
          yield { type: 'text-delta', index: textBlock.index, text: content }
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
            if (id !== undefined && id !== block.content.id) return malformed('tool call id changed mid-stream')
            if (name !== undefined && name !== block.content.name) return malformed('tool name changed mid-stream')
          }
          if (args !== undefined && args.length > 0) {
            block.json += args
            yield { type: 'tool-call-delta', index: block.index, id: block.content.id, argumentsDelta: args }
          }
        }
      }
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      // Some OpenAI-compatible providers repeat the same finish reason on the usage chunk.
      if (finish === undefined) {
        finish = stopReason(choice.finish_reason)
        finishReason = choice.finish_reason
      } else if (choice.finish_reason !== finishReason) {
        return malformed('duplicate finish reason')
      }
    }
  }

  if (finish === undefined) throw new LlmError('Doubao Seed stream ended without a finish reason', 'STREAM_CLOSED')
  if (blocks.length === 0 && finish.kind === 'stop') throw new LlmError('Doubao Seed returned no content', 'EMPTY_RESPONSE')
  for (const block of blocks) {
    if (block.content.type === 'tool-call') {
      block.content.arguments = block.json.length === 0 ? '{}' : block.json
      // Truncated arguments are already marked by the finish reason; other outcomes must be valid JSON.
      if (finish.kind !== 'max-tokens' && finish.kind !== 'error' && finish.kind !== 'aborted') {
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
