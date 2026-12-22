import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createDeveloperMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  resolveRetryPolicy,
} from '@dsh-mini/llm'
import type { GenerateOptions, StreamChunk } from '@dsh-mini/llm'
import { providerError } from '../packages/llm/llm-openai-responses/src/sse.ts'
import { DONE } from '../packages/llm/llm-openai-responses/src/sse.ts'
import { serialize } from '../packages/llm/llm-openai-responses/src/serialize.ts'
import { translate } from '../packages/llm/llm-openai-responses/src/translate.ts'
import { ResponsesAdapter } from '../packages/llm/llm-openai-responses/src/adapter.ts'
import type { ResponsesConnectionOptions } from '../packages/llm/llm-openai-responses/src/types.ts'

const connection: ResponsesConnectionOptions = {
  baseURL: 'https://api.openai.com/v1',
  reasoningEffort: undefined,
  maxTokens: 1024,
  defaultContextWindow: 4096,
  models: [{ id: 'gpt-test', maxTokens: 512 }],
  streamIdleTimeoutMs: 1000,
  retryPolicy: resolveRetryPolicy(undefined, 'llm-openai-responses test'),
}

async function collect(
  events: AsyncIterable<Record<string, unknown> | typeof DONE>,
  label?: string,
): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of translate(events, label)) chunks.push(chunk)
  return chunks
}

async function* eventStream(events: Array<Record<string, unknown> | typeof DONE>) {
  for (const event of events) yield event
}

test('serialize maps system, developer, tool calls, and tool results', () => {
  const messages = [
    createSystemMessage('system prompt'),
    createDeveloperMessage({
      content: [{ type: 'text', text: 'tool update' }],
      source: { kind: 'runtime-context' },
    }),
    createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }),
    createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: ToolCallId('call_1'), name: 'lookup', arguments: '{"q":"x"}' },
      ],
      source: { provider: 'openai-responses', model: 'gpt-test' },
    }),
    createToolResultMessage({
      callId: ToolCallId('call_1'),
      content: [{ type: 'text', text: 'result' }],
      isError: false,
    }),
  ]
  const options: GenerateOptions = {
    provider: 'openai-responses',
    model: 'gpt-test',
    system: 'one-shot system',
    messages,
    maxTokens: 128,
    temperature: 0.2,
    reasoningEffort: ReasoningEffortId('low'),
    tools: [{ name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } }],
  }

  const body = serialize(options, connection)

  assert.equal(body.model, 'gpt-test')
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.max_output_tokens, 128)
  assert.equal(body.instructions, 'one-shot system')
  assert.deepEqual(body.reasoning, { effort: 'low' })
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.input, [
    { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'system prompt' }] },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'tool update' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'calling' }] },
    { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'result' },
  ])
  assert.deepEqual(body.tools, [
    { type: 'function', name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } },
  ])
  assert.equal(body.parallel_tool_calls, true)
})

test('serialize falls back to the catalog model output cap', () => {
  const options: GenerateOptions = {
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }
  assert.equal(serialize(options, connection).max_output_tokens, 512)
})

test('serialize omits reasoning when effort is off or unset', () => {
  const base: GenerateOptions = {
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }
  assert.equal(serialize(base, connection).reasoning, undefined)
  assert.equal(
    serialize({ ...base, reasoningEffort: ReasoningEffortId('off') }, connection).reasoning,
    undefined,
  )
})

test('serialize uses the configured default effort when the caller omits one', () => {
  const configured: ResponsesConnectionOptions = { ...connection, reasoningEffort: 'medium' }
  const options: GenerateOptions = {
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }
  assert.deepEqual(serialize(options, configured).reasoning, { effort: 'medium' })
})

test('serialize rejects stop sequences and unsupported reasoning efforts', () => {
  const base: GenerateOptions = {
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }
  assert.throws(() => serialize({ ...base, stop: ['END'] }, connection), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'UNSUPPORTED_REQUEST')
    return true
  })
  assert.throws(() => serialize({
    ...base,
    reasoningEffort: ReasoningEffortId('on'),
  }, connection), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'UNSUPPORTED_REASONING_EFFORT')
    return true
  })
})

test('serialize rejects orphan tool calls and orphan tool results', () => {
  const assistant = createAssistantMessage({
    content: [{ type: 'tool-call', id: ToolCallId('call_1'), name: 'lookup', arguments: '{}' }],
    source: { provider: 'openai-responses', model: 'gpt-test' },
  })
  assert.throws(() => serialize({
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [assistant],
  }, connection), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'INVALID_REQUEST')
    return true
  })
  assert.throws(() => serialize({
    provider: 'openai-responses',
    model: 'gpt-test',
    messages: [createToolResultMessage({
      callId: ToolCallId('call_missing'),
      content: [{ type: 'text', text: 'result' }],
      isError: false,
    })],
  }, connection), (error: unknown) => {
    assert.ok(error instanceof LlmError)
    assert.equal(error.code, 'INVALID_REQUEST')
    return true
  })
})

test('translate emits reasoning, text, usage, and a stop finish', async () => {
  const chunks = await collect(eventStream([
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'think ' },
    { type: 'response.reasoning_text.delta', output_index: 0, delta: 'more' },
    { type: 'response.output_item.added', output_index: 1, item: { type: 'message', role: 'assistant' } },
    { type: 'response.output_text.delta', output_index: 1, delta: 'Hello' },
    { type: 'response.output_text.delta', output_index: 1, delta: ' world' },
    {
      type: 'response.completed',
      response: {
        id: 'resp_1',
        status: 'completed',
        usage: {
          input_tokens: 10,
          input_tokens_details: { cached_tokens: 4 },
          output_tokens: 5,
          output_tokens_details: { reasoning_tokens: 2 },
          total_tokens: 15,
        },
      },
    },
  ]))

  const kinds = chunks.map(chunk => chunk.type)
  assert.deepEqual(kinds, [
    'block-start', 'reasoning-delta', 'reasoning-delta',
    'block-start', 'text-delta', 'text-delta',
    'block-end', 'block-end', 'usage', 'finish',
  ])
  const finish = chunks.at(-1)!
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' } })
  const usage = chunks.find(chunk => chunk.type === 'usage')
  assert.deepEqual(usage, {
    type: 'usage',
    usage: {
      inputTokens: 6,
      outputTokens: 5,
      totalTokens: 15,
      cacheReadTokens: 4,
      reasoningTokens: 2,
    },
  })
  const reasoningEnd = chunks.filter(chunk => chunk.type === 'block-end')[0]
  assert.deepEqual(reasoningEnd?.block, { type: 'reasoning', text: 'think more' })
  const textEnd = chunks.filter(chunk => chunk.type === 'block-end')[1]
  assert.deepEqual(textEnd?.block, { type: 'text', text: 'Hello world' })
})

test('translate assembles streamed function calls and reports tool-calls', async () => {
  const chunks = await collect(eventStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"x"}' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' } },
    {
      type: 'response.completed',
      response: { id: 'resp_2', status: 'completed', usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 } },
    },
  ]))

  const finish = chunks.at(-1)
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'tool-calls' } })
  const callEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(callEnd?.block, {
    type: 'tool-call',
    id: ToolCallId('call_1'),
    name: 'lookup',
    arguments: '{"q":"x"}',
  })
})

test('translate passes malformed function arguments through instead of aborting the stream', async () => {
  const chunks = await collect(eventStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '' },
    },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":' } },
    { type: 'response.completed', response: { id: 'resp_2b', status: 'completed' } },
  ]))

  const finish = chunks.at(-1)
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'tool-calls' } })
  const callEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(callEnd?.block, {
    type: 'tool-call',
    id: ToolCallId('call_1'),
    name: 'lookup',
    arguments: '{"q":',
  })
})

test('translate defaults empty function arguments to an empty object', async () => {
  const chunks = await collect(eventStream([
    {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'function_call', call_id: 'call_1', name: 'ping', arguments: '' },
    },
    { type: 'response.completed', response: { id: 'resp_3', status: 'completed' } },
  ]))

  const callEnd = chunks.find(chunk => chunk.type === 'block-end')
  assert.deepEqual(callEnd?.block, {
    type: 'tool-call',
    id: ToolCallId('call_1'),
    name: 'ping',
    arguments: '{}',
  })
})

test('translate maps incomplete max_output_tokens to a max-tokens finish', async () => {
  const chunks = await collect(eventStream([
    { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
    {
      type: 'response.incomplete',
      response: { id: 'resp_4', incomplete_details: { reason: 'max_output_tokens' } },
    },
  ]))

  const finish = chunks.at(-1)
  assert.deepEqual(finish, { type: 'finish', reason: { kind: 'max-tokens' } })
})

test('translate maps a failed response to an error finish', async () => {
  const chunks = await collect(eventStream([
    {
      type: 'response.failed',
      response: { id: 'resp_5', error: { code: 'server_error', message: 'the server tripped' } },
    },
  ]))

  const finish = chunks.at(-1)
  assert.deepEqual(finish, {
    type: 'finish',
    reason: { kind: 'error', failure: { message: 'the server tripped', code: 'PROVIDER_ERROR' } },
  })
})

test('translate throws when the stream ends without a terminal event', async () => {
  await assert.rejects(
    collect(eventStream([
      { type: 'response.output_text.delta', output_index: 0, delta: 'partial' },
    ])),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'STREAM_CLOSED')
      return true
    },
  )
})

test('translate rejects malformed argument deltas', async () => {
  await assert.rejects(
    collect(eventStream([
      { type: 'response.output_text.delta', output_index: 0, delta: 'text' },
      { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' },
    ])),
    (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'MALFORMED_RESPONSE')
      assert.match(error.message, /non-function-call/)
      return true
    },
  )
})

test('providerError classifies OpenAI HTTP failures', () => {
  const unauthorized = providerError({ error: { message: 'bad key', type: 'authentication_error' } }, 401)
  assert.equal(unauthorized.code, 'AUTH')

  const rateLimited = providerError({ error: { message: 'slow down', type: 'rate_limit_error' } }, 429)
  assert.equal(rateLimited.code, 'RATE_LIMIT')

  const quota = providerError({ error: { message: 'You exceeded your quota' } }, 402)
  assert.equal(quota.code, 'QUOTA')

  const invalid = providerError({ error: { message: 'bad body', type: 'invalid_request_error' } }, 400)
  assert.equal(invalid.code, 'INVALID_REQUEST')

  const server = providerError({ error: { message: 'boom' } }, 503)
  assert.equal(server.code, 'SERVER')
})

test('providerInfo reports the configured provider label', () => {
  const adapter = new ResponsesAdapter({
    providerName: 'OpenAI (Responses)',
    options: () => connection,
    resolveApiKey: async () => 'test-key',
  })
  assert.deepEqual(adapter.providerInfo('openai-responses'), {
    id: 'openai-responses',
    name: 'OpenAI (Responses)',
  })
})

test('adapter streams from the responses endpoint with bearer auth', async () => {
  const originalFetch = globalThis.fetch
  const events = [
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', output_index: 0, delta: 'Hi' })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: 'response.completed',
      response: { id: 'resp_6', status: 'completed', usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
    })}\n\n`,
  ]
  let capturedUrl = ''
  let capturedHeaders: Headers | undefined
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    capturedUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    capturedHeaders = new Headers(options?.headers)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder()
        for (const event of events) controller.enqueue(encoder.encode(event))
        controller.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  try {
    const adapter = new ResponsesAdapter({ options: () => connection, resolveApiKey: async () => 'test-key' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'openai-responses',
      model: 'gpt-test',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) {
      chunks.push(chunk)
    }
    assert.equal(capturedUrl, 'https://api.openai.com/v1/responses')
    assert.equal(capturedHeaders?.get('authorization'), 'Bearer test-key')
    assert.equal(capturedHeaders?.get('accept'), 'text/event-stream')
    const finish = chunks.at(-1)
    assert.deepEqual(finish, { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('adapter normalizes an HTTP 401 into an AUTH error', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(
    JSON.stringify({ error: { message: 'bad key', type: 'authentication_error' } }),
    { status: 401, headers: { 'content-type': 'application/json' } },
  )) as typeof fetch
  try {
    const adapter = new ResponsesAdapter({ options: () => connection, resolveApiKey: async () => 'bad-key' })
    const consume = async (): Promise<void> => {
      for await (const chunk of adapter.stream({
        provider: 'openai-responses',
        model: 'gpt-test',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      })) {
        void chunk
      }
    }
    await assert.rejects(consume(), (error: unknown) => {
      assert.ok(error instanceof LlmError)
      assert.equal(error.code, 'AUTH')
      return true
    })
  } finally {
    globalThis.fetch = originalFetch
  }
})
