/** The supported subset of the OpenAI-compatible Chat Completions protocol. */

/** One function invocation requested by the model. */
export interface WireToolCall {
  id: string
  type: 'function'
  function: {
    name: string
    /** Raw JSON string, exactly as the model produced it. */
    arguments: string
  }
}

/** One conversation turn in the provider's chat vocabulary. */
export interface WireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: string
  tool_calls?: WireToolCall[]
  tool_call_id?: string
}

/** One callable tool declaration. */
export interface WireTool {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: Record<string, unknown>
  }
}

/** JSON body submitted to the resolved chat-completions endpoint. */
export interface WireRequest {
  model: string
  stream: true
  stream_options: { include_usage: true }
  messages: WireMessage[]
  max_tokens: number
  temperature?: number
  stop?: string[]
  tools?: WireTool[]
  /** Let one assistant turn contain multiple tool calls (provider-dependent support). */
  parallel_tool_calls?: true
  thinking?: { type: 'enabled' | 'disabled' | 'auto' }
}
