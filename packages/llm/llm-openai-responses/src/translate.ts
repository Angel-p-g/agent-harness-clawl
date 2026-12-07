/** Translate Responses API stream events into the Harness stream protocol. */

import { LlmError, ToolCallId } from '@dsh-mini/llm'
import type { FinishReason, ReasoningBlock, StreamChunk, TextBlock, TokenUsage, ToolCallBlock } from '@dsh-mini/llm'
import { DONE, object } from './sse.ts'
import type { ResponsesEvent } from './sse.ts'

type EmittedBlock = TextBlock | ReasoningBlock | ToolCallBlock

interface BlockState<T extends EmittedBlock> {
  index: number
  content: T
  json: string
}

function malformed(detail: string): never {
  throw new LlmError(`Responses stream: ${detail}`, 'MALFORMED_RESPONSE')
}

function count(value: unknown, name: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return malformed(`invalid ${name}`)
  return value as number
}

function optionalCount(value: unknown, name: string): number | undefined {
  return value === undefined || value === null ? undefined : count(value, name)
}

function outputIndexOf(event: Record<string, unknown>): number {
  return count(event.output_index, 'output_index')
}

function deltaText(event: Record<string, unknown>): string {
  if (typeof event.delta !== 'string') return malformed('event delta must be a string')
  return event.delta
}

/** Provider totals fold cache hits into the input count; the harness keeps them disjoint. */
function usageOf(raw: unknown): TokenUsage {
  const fields = object(raw)
  const input = count(fields.input_tokens, 'input_tokens')
  const output = count(fields.output_tokens, 'output_tokens')
  const total = optionalCount(fields.total_tokens, 'total_tokens')
  const inputDetails = fields.input_tokens_details === undefined || fields.input_tokens_details === null
    ? undefined
    : object(fields.input_tokens_details)
  const cached = optionalCount(inputDetails?.cached_tokens, 'input_tokens_details.cached_tokens') ?? 0
  if (cached > input) return malformed('cached tokens exceed input tokens')
  const outputDetails = fields.output_tokens_details === undefined || fields.output_tokens_details === null
    ? undefined
    : object(fields.output_tokens_details)
  const reasoning = optionalCount(outputDetails?.reasoning_tokens, 'output_tokens_details.reasoning_tokens')
  return {
    inputTokens: input - cached,
    outputTokens: output,
    ...total === undefined ? {} : { totalTokens: total },
    ...cached === 0 ? {} : { cacheReadTokens: cached },
    ...reasoning === undefined ? {} : { reasoningTokens: reasoning },
  }
}

function failureOf(raw: unknown, label: string): FinishReason {
  const source = typeof raw === 'object' && raw !== null && typeof (raw as Record<string, unknown>).message === 'string'
    ? (raw as Record<string, unknown>).message as string
    : `${label} response failed`
  return { kind: 'error', failure: { message: source, code: 'PROVIDER_ERROR' } }
}

/**
 * Translate decoded provider events into the Harness stream protocol.
 * Block indexes correlate provider `output_index` values; blocks close in
 * first-seen order at stream end, matching the seam's terminal block batch.
 * @param events - framed, decoded provider events in arrival order.
 * @param label - provider display name used in diagnostics.
 * @returns blocks, one final usage value when disclosed, and exactly one terminal finish.
 */
export async function* translate(
  events: AsyncIterable<ResponsesEvent>,
  label = 'OpenAI Responses',
): AsyncGenerator<StreamChunk> {
  const blocks: BlockState<EmittedBlock>[] = []
  const byOutput = new Map<number, BlockState<EmittedBlock>>()
  let nextIndex = 0
  let finish: FinishReason | undefined
  let usage: TokenUsage | undefined

  const open = <T extends EmittedBlock>(output: number, content: T): BlockState<T> => {
    const block = { index: nextIndex++, content, json: '' }
    blocks.push(block)
    byOutput.set(output, block)
    return block
  }

  for await (const event of events) {
    if (event === DONE) break
    switch (event.type) {
      case 'response.output_item.added': {
        const item = object(event.item)
        const output = outputIndexOf(event)
        if (item.type === 'function_call') {
          if (typeof item.call_id !== 'string' || item.call_id.length === 0) return malformed('function call requires a call_id')
          if (typeof item.name !== 'string' || item.name.length === 0) return malformed('function call requires a name')
          const block = open(output, { type: 'tool-call', id: ToolCallId(item.call_id), name: item.name, arguments: '' })
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
          yield { type: 'tool-call-delta', index: block.index, id: block.content.id, name: block.content.name, argumentsDelta: '' }
        }
        // Message and reasoning items open lazily at their first delta.
        break
      }
      case 'response.output_text.delta': {
        const output = outputIndexOf(event)
        let block = byOutput.get(output)
        if (block === undefined) {
          block = open(output, { type: 'text', text: '' })
          yield { type: 'block-start', index: block.index, blockType: 'text' }
        }
        if (block.content.type !== 'text') return malformed('text delta for a non-text output item')
        const text = deltaText(event)
        block.content.text += text
        yield { type: 'text-delta', index: block.index, text }
        break
      }
      case 'response.function_call_arguments.delta': {
        const output = outputIndexOf(event)
        const block = byOutput.get(output)
        if (block === undefined) return malformed('argument delta for an unknown output item')
        if (block.content.type !== 'tool-call') return malformed('argument delta for a non-function-call output item')
        const text = deltaText(event)
        block.json += text
        yield { type: 'tool-call-delta', index: block.index, id: block.content.id, argumentsDelta: text }
        break
      }
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta': {
        const output = outputIndexOf(event)
        let block = byOutput.get(output)
        if (block === undefined) {
          block = open(output, { type: 'reasoning', text: '' })
          yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
        }
        if (block.content.type !== 'reasoning') return malformed('reasoning delta for a non-reasoning output item')
        const text = deltaText(event)
        block.content.text += text
        yield { type: 'reasoning-delta', index: block.index, text }
        break
      }
      case 'response.output_item.done': {
        // A completed function-call item is authoritative over accumulated deltas.
        const item = object(event.item)
        if (item.type !== 'function_call') break
        const block = byOutput.get(outputIndexOf(event))
        if (block === undefined || block.content.type !== 'tool-call') {
          return malformed('completed function call for an unknown output item')
        }
        if (typeof item.arguments !== 'string') return malformed('completed function call requires string arguments')
        block.json = item.arguments
        break
      }
      case 'response.completed': {
        const response = object(event.response)
        if (response.usage !== undefined && response.usage !== null) usage = usageOf(response.usage)
        finish = blocks.some(block => block.content.type === 'tool-call')
          ? { kind: 'tool-calls' }
          : { kind: 'stop' }
        break
      }
      case 'response.incomplete': {
        const response = object(event.response)
        const details = response.incomplete_details === undefined || response.incomplete_details === null
          ? undefined
          : object(response.incomplete_details)
        finish = details?.reason === 'max_output_tokens'
          ? { kind: 'max-tokens' }
          : details?.reason === 'content_filter'
            ? { kind: 'content-filter', failure: { message: `${label} stopped generation under its safety policy`, code: 'CONTENT_FILTER' } }
            : failureOf(details?.reason, label)
        break
      }
      case 'response.failed': {
        const response = object(event.response)
        finish = failureOf(response.error, label)
        break
      }
      default:
        // response.created, content_part.*, annotation, and unknown events carry no harness-visible delta.
        break
    }
  }

  if (finish === undefined) throw new LlmError(`${label} stream ended without a terminal response event`, 'STREAM_CLOSED')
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
