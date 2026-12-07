/** Map provider-neutral messages and tools to the Responses API body. */

import { LlmError, ReasoningEffortId } from '@dsh-mini/llm'
import type { ContentBlock, GenerateOptions } from '@dsh-mini/llm'
import type { ResponsesConnectionOptions } from './types.ts'
import type { WireInput, WireRequest, WireTool } from './wire-types.ts'

function unsupported(type: string): never {
  throw new LlmError(`OpenAI Responses cannot represent ${type}`, 'UNSUPPORTED_CONTENT')
}

/** Concatenate text blocks; any other block is unsupported at this position. */
function joinText(blocks: readonly ContentBlock[], context: string): string {
  let text = ''
  for (const block of blocks) {
    if (block.type !== 'text') return unsupported(`${context} content ${block.type}`)
    text += block.text
  }
  return text
}

function effortOf(effort: ReasoningEffortId): 'low' | 'medium' | 'high' {
  switch (effort) {
    case 'low': return 'low'
    case 'medium': return 'medium'
    case 'high': return 'high'
    default:
      throw new LlmError(`OpenAI Responses does not support reasoning effort ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
}

/**
 * Serialize one complete request. History system and developer messages become
 * same-role input items in place; a one-shot `system` prompt maps to the
 * dedicated `instructions` slot. Reasoning is regenerated per request and has
 * no replay slot, so reasoning blocks are dropped. The Responses wire has no
 * stop-sequence field.
 * @param options - provider-neutral request.
 * @param connection - validated defaults and endpoint facts.
 * @returns the Responses API JSON body.
 */
export function serialize(options: GenerateOptions<string>, connection: ResponsesConnectionOptions): WireRequest {
  if (options.stop !== undefined && options.stop.length > 0) {
    throw new LlmError('OpenAI Responses does not support stop sequences', 'UNSUPPORTED_REQUEST')
  }
  const input: WireInput[] = []
  // A function_call must be answered by a function_call_output before the next
  // assistant item; the pending set rejects orphan calls and orphan outputs.
  let pending = new Set<string>()
  for (const message of options.messages) {
    switch (message.role) {
      case 'system': case 'developer': {
        const text = joinText(message.content, message.role)
        if (text.length > 0) input.push({ type: 'message', role: message.role, content: [{ type: 'input_text', text }] })
        break
      }
      case 'user': {
        const text = joinText(message.content, 'user')
        if (text.length > 0) input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] })
        break
      }
      case 'assistant': {
        let text = ''
        const calls: { call_id: string; name: string; arguments: string }[] = []
        for (const block of message.content) {
          if (block.type === 'text') text += block.text
          else if (block.type === 'reasoning') continue
          else if (block.type === 'tool-call') {
            calls.push({ call_id: block.id, name: block.name, arguments: block.arguments.length === 0 ? '{}' : block.arguments })
          } else return unsupported(`assistant content ${block.type}`)
        }
        if (text.length > 0) {
          input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })
        }
        for (const call of calls) input.push({ type: 'function_call', ...call })
        pending = new Set(calls.map(call => call.call_id))
        if (pending.size !== calls.length) {
          throw new LlmError('OpenAI Responses duplicate tool call id', 'INVALID_REQUEST')
        }
        break
      }
      case 'tool': {
        const text = joinText(message.content, 'tool-result')
        if (!pending.delete(message.toolCallId)) {
          throw new LlmError('OpenAI Responses tool result has no matching call', 'INVALID_REQUEST')
        }
        input.push({ type: 'function_call_output', call_id: message.toolCallId, output: text })
        break
      }
    }
  }
  if (pending.size > 0) {
    throw new LlmError('OpenAI Responses history ends with unresolved tools', 'INVALID_REQUEST')
  }
  const model = connection.models.find(entry => entry.id === options.model)
  const effort = options.reasoningEffort
    ?? (connection.reasoningEffort === undefined ? undefined : ReasoningEffortId(connection.reasoningEffort))
  const tools: WireTool[] | undefined = options.tools === undefined || options.tools.length === 0
    ? undefined
    : options.tools.map(tool => ({
      type: 'function',
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }))
  return {
    model: options.model,
    input,
    stream: true,
    store: false,
    max_output_tokens: options.maxTokens ?? model?.maxTokens ?? connection.maxTokens,
    ...options.system === undefined || options.system.length === 0 ? {} : { instructions: options.system },
    ...effort === undefined || effort === 'off' ? {} : { reasoning: { effort: effortOf(effort) } },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...tools === undefined ? {} : { tools, parallel_tool_calls: true },
  }
}
