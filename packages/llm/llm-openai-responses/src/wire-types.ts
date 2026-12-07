/** The supported subset of the OpenAI Responses wire protocol. */

/** One text part inside a message item. */
export interface WireTextPart {
  type: 'input_text' | 'output_text'
  text: string
}

/** One conversation item in the provider's input vocabulary. */
export type WireInput =
  | { type: 'message'; role: 'system' | 'developer' | 'user' | 'assistant'; content: WireTextPart[] }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string }

/** One callable function tool declaration. */
export interface WireTool {
  type: 'function'
  name: string
  description: string
  parameters: Record<string, unknown>
}

/** JSON body submitted to the resolved responses endpoint. */
export interface WireRequest {
  model: string
  input: WireInput[]
  stream: true
  /** Stateless harness calls never persist provider-side conversation state. */
  store: false
  max_output_tokens: number
  instructions?: string
  temperature?: number
  reasoning?: { effort: 'low' | 'medium' | 'high' }
  tools?: WireTool[]
  parallel_tool_calls?: true
}
