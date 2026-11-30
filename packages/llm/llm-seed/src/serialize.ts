/** Map provider-neutral messages and tools to the Chat Completions body. */

import { LlmError } from '@dsh-mini/llm'
import type { ContentBlock, GenerateOptions, ReasoningEffortId } from '@dsh-mini/llm'
import type { SeedConnectionOptions } from './types.ts'
import type { WireMessage, WireRequest, WireTool, WireToolCall } from './wire-types.ts'

function unsupported(type: string): never {
  throw new LlmError(`Doubao Seed cannot represent ${type}`, 'UNSUPPORTED_CONTENT')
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

/** Merge consecutive system messages so providers see one prompt preamble. */
function pushSystem(messages: WireMessage[], text: string): void {
  if (text.length === 0) return
  const last = messages.at(-1)
  if (last?.role === 'system' && last.content !== undefined) {
    last.content = `${last.content}\n\n${text}`
    return
  }
  messages.push({ role: 'system', content: text })
}

function assistant(message: Extract<GenerateOptions['messages'][number], { role: 'assistant' }>): WireMessage | undefined {
  let text = ''
  const calls: WireToolCall[] = []
  for (const block of message.content) {
    if (block.type === 'text') {
      text += block.text
    } else if (block.type === 'reasoning') {
      // Thinking is regenerated per request; the wire has no replay slot for it.
      continue
    } else if (block.type === 'tool-call') {
      calls.push({
        id: block.id,
        type: 'function',
        function: { name: block.name, arguments: block.arguments.length === 0 ? '{}' : block.arguments },
      })
    } else {
      return unsupported(`assistant content ${block.type}`)
    }
  }
  if (text.length === 0 && calls.length === 0) return undefined
  return {
    role: 'assistant',
    ...text.length === 0 ? {} : { content: text },
    ...calls.length === 0 ? {} : { tool_calls: calls },
  }
}

function thinkingOfEffort(effort: ReasoningEffortId): 'enabled' | 'disabled' | 'auto' {
  switch (effort) {
    case 'off': return 'disabled'
    case 'auto': return 'auto'
    case 'on': return 'enabled'
    default:
      throw new LlmError(`Doubao Seed does not support reasoning effort ${effort}`, 'UNSUPPORTED_REASONING_EFFORT')
  }
}

/**
 * Serialize one complete request.
 * @param options - provider-neutral request.
 * @param connection - validated defaults and endpoint facts.
 * @returns the Chat Completions JSON body.
 */
export function serialize(options: GenerateOptions<string>, connection: SeedConnectionOptions): WireRequest {
  const messages: WireMessage[] = []
  if (options.system !== undefined) pushSystem(messages, options.system)
  for (const message of options.messages) {
    switch (message.role) {
      case 'system':
      case 'developer':
        pushSystem(messages, joinText(message.content, message.role))
        break
      case 'user': {
        const text = joinText(message.content, 'user')
        if (text.length > 0) messages.push({ role: 'user', content: text })
        break
      }
      case 'assistant': {
        const wire = assistant(message)
        if (wire !== undefined) messages.push(wire)
        break
      }
      case 'tool':
        messages.push({
          role: 'tool',
          tool_call_id: message.toolCallId,
          content: joinText(message.content, 'tool-result'),
        })
        break
    }
  }
  const model = connection.models.find(entry => entry.id === options.model)
  const thinking = options.reasoningEffort === undefined
    ? connection.thinking === undefined ? undefined : { type: connection.thinking }
    : { type: thinkingOfEffort(options.reasoningEffort) }
  const tools: WireTool[] | undefined = options.tools === undefined || options.tools.length === 0
    ? undefined
    : options.tools.map(tool => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  return {
    model: options.model,
    stream: true,
    stream_options: { include_usage: true },
    messages,
    max_tokens: options.maxTokens ?? model?.maxTokens ?? connection.maxTokens,
    ...thinking === undefined ? {} : { thinking },
    ...options.temperature === undefined ? {} : { temperature: options.temperature },
    ...options.stop === undefined ? {} : { stop: options.stop },
    ...tools === undefined ? {} : { tools, parallel_tool_calls: true },
  }
}
