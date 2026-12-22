import assert from 'node:assert/strict'
import test from 'node:test'
import {
  LlmError,
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
  resolveRetryPolicy,
} from '@dsh-mini/llm'
import type { GenerateOptions, StreamChunk } from '@dsh-mini/llm'
import { providerError } from '../packages/llm/llm-seed/src/sse.ts'
import { serialize } from '../packages/llm/llm-seed/src/serialize.ts'
import { DONE } from '../packages/llm/llm-seed/src/sse.ts'
import { translate } from '../packages/llm/llm-seed/src/translate.ts'
import { SeedAdapter } from '../packages/llm/llm-seed/src/adapter.ts'
import type { SeedConnectionOptions } from '../packages/llm/llm-seed/src/types.ts'

const connection: SeedConnectionOptions = {
  baseURL: 'https://ark.example.test/api/v3',
  thinking: undefined,
  maxTokens: 1024,
  defaultContextWindow: 4096,
  models: [{ id: 'doubao-seed', maxTokens: 512 }],
  streamIdleTimeoutMs: 1000,
  retryPolicy: resolveRetryPolicy(undefined, 'llm-seed test'),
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

test('serialize maps system, user, assistant tool calls, and tool results', () => {
  const messages = [
    createSystemMessage('system prompt'),
    createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }),
    createAssistantMessage({
      content: [
        { type: 'reasoning', text: 'thinking' },
        { type: 'text', text: 'calling' },
        { type: 'tool-call', id: ToolCallId('call_1'), name: 'lookup', arguments: '{"q":"x"}' },
      ],
      source: { provider: 'seed', model: 'doubao-seed' },
    }),
    createToolResultMessage({
      callId: ToolCallId('call_1'),
      content: [{ type: 'text', text: 'result' }],
      isError: false,
    }),
  ]
  const options: GenerateOptions = {
    provider: 'seed',
    model: 'doubao-seed',
    system: 'one-shot system',
    messages,
    maxTokens: 128,
    temperature: 0.2,
    stop: ['END'],
    reasoningEffort: ReasoningEffortId('on'),
    tools: [{ name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } }],
  }

  const body = serialize(options, connection)

  assert.equal(body.model, 'doubao-seed')
  assert.equal(body.stream, true)
  assert.deepEqual(body.stream_options, { include_usage: true })
  assert.equal(body.max_tokens, 128)
  assert.deepEqual(body.thinking, { type: 'enabled' })
  assert.equal(body.temperature, 0.2)
  assert.deepEqual(body.stop, ['END'])
  assert.deepEqual(body.messages, [
    { role: 'system', content: 'one-shot system\n\nsystem prompt' },
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: 'calling',
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', content: 'result' },
  ])
  assert.deepEqual(body.tools, [
    { type: 'function', function: { name: 'lookup', description: 'Look up a value', parameters: { type: 'object' } } },
  ])
  assert.equal(body.parallel_tool_calls, true)
})

test('serialize falls back to the catalog model output cap', () => {
  const options: GenerateOptions = {
    provider: 'seed',
    model: 'doubao-seed',
    messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
  }
  assert.equal(serialize(options, connection).max_tokens, 512)
})

test('translate emits reasoning, text, usage, and a stop finish', async () => {
  const chunks = await collect(eventStream([
    { choices: [{ delta: { reasoning_content: 'think ' } }] },
    { choices: [{ delta: { reasoning_content: 'more' } }] },
    { choices: [{ delta: { content: 'Hello' } }] },
    { choices: [{ delta: { content: ' world' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    {
      choices: [],
      usage: {
        prompt_tokens: 10,
        completion_tokens: 5,
        total_tokens: 15,
        prompt_tokens_details: { cached_tokens: 4 },
        completion_tokens_details: { reasoning_tokens: 2 },
      },
    },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'think ' },
    { type: 'reasoning-delta', index: 0, text: 'more' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: 'Hello' },
    { type: 'text-delta', index: 1, text: ' world' },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think more' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'Hello world' } },
    {
      type: 'usage',
      usage: {
        inputTokens: 6,
        outputTokens: 5,
        totalTokens: 15,
        cacheReadTokens: 4,
        reasoningTokens: 2,
      },
    },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('translate assembles streamed tool arguments', async () => {
  const chunks = await collect(eventStream([
    {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } }],
        },
      }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'lookup', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '{"q":' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '"x"}' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})

test('translate passes malformed tool arguments through instead of aborting the stream', async () => {
  const chunks = await collect(eventStream([
    {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '' } }],
        },
      }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"q":' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'lookup', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '{"q":' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'lookup', arguments: '{"q":' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})

test('translate ignores empty id and name repeated on continuation deltas', async () => {
  const chunks = await collect(eventStream([
    {
      choices: [{
        delta: {
          tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'web-search', arguments: '' } }],
        },
      }],
    },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: '', function: { name: '', arguments: '{"queries":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: '', arguments: '["x"]}' } }] } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'web-search', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '{"queries":' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '["x"]}' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'web-search', arguments: '{"queries":["x"]}' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})

test('translate recovers tool calls embedded in content', async () => {
  const embedded = JSON.stringify({
    index: 0,
    finish_reason: 'tool_calls',
    delta: {
      role: 'assistant',
      tool_calls: [{
        id: 'call_1',
        index: 0,
        type: 'function',
        function: { name: 'web-search', arguments: '{"queries":["x"]}' },
      }],
    },
  })
  const chunks = await collect(eventStream([
    { choices: [{ delta: { content: `>\n${embedded}` } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', name: 'web-search', argumentsDelta: '' },
    { type: 'tool-call-delta', index: 0, id: 'call_1', argumentsDelta: '{"queries":["x"]}' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: 'call_1', name: 'web-search', arguments: '{"queries":["x"]}' },
    },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ])
})

test('translate splits a split think-tag close from an embedded tool call', async () => {
  const embedded = JSON.stringify({
    index: 0,
    finish_reason: 'tool_calls',
    delta: {
      tool_calls: [{
        id: 'call_1',
        index: 0,
        type: 'function',
        function: { name: 'read', arguments: '{"file_path":"package.json"}' },
      }],
    },
  })
  const chunks = await collect(eventStream([
    { choices: [{ delta: { content: '<think>想</' } }] },
    { choices: [{ delta: { content: 'think' } }] },
    { choices: [{ delta: { content: `>\n${embedded}` } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
    DONE,
  ]))

  const reasoning = chunks
    .filter(chunk => chunk.type === 'reasoning-delta')
    .map(chunk => chunk.text)
    .join('')
  let text = ''
  for (const chunk of chunks) if (chunk.type === 'text-delta') text += chunk.text
  assert.equal(reasoning, '想')
  assert.equal(text, '')
  assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'reasoning' && chunk.block.text === '想'))
  assert.ok(chunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call'))
})

test('translate separates inline thinking from the answer across chunks', async () => {
  const chunks = await collect(eventStream([
    { choices: [{ delta: { content: '<th' } }] },
    { choices: [{ delta: { content: 'ink>先想</thi' } }] },
    { choices: [{ delta: { content: 'nk>答案' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    DONE,
  ]))

  const reasoning = chunks
    .filter(chunk => chunk.type === 'reasoning-delta')
    .map(chunk => chunk.text)
    .join('')
  const text = chunks
    .filter(chunk => chunk.type === 'text-delta')
    .map(chunk => chunk.text)
    .join('')
  assert.equal(reasoning, '先想')
  assert.equal(text, '答案')
  assert.deepEqual(chunks.filter(chunk => chunk.type === 'block-end').map(chunk => chunk.block.type), ['reasoning', 'text'])
})

const CONTENT_FILTER_NOTICE = '[提示] 当前模型的安全策略拦截了本次回答（可能涉及敏感词），请修改问题或切换模型。'

test('translate keeps partial text when the provider filters the response', async () => {
  for (const finishReason of ['content_filter', 'sensitive']) {
    const chunks = await collect(eventStream([
      { choices: [{ delta: { content: 'partial' } }] },
      { choices: [{ delta: {}, finish_reason: finishReason }] },
      DONE,
    ]))
    assert.deepEqual(chunks.find(chunk => chunk.type === 'block-end'), {
      type: 'block-end',
      index: 0,
      block: { type: 'text', text: 'partial' },
    })
    assert.deepEqual(chunks.at(-1), {
      type: 'finish',
      reason: {
        kind: 'content-filter',
        failure: { message: CONTENT_FILTER_NOTICE, code: 'CONTENT_FILTER' },
      },
    })
  }
})

test('translate uses the provider label for unknown finish reasons', async () => {
  const chunks = await collect(eventStream([
    { choices: [{ delta: { content: 'partial' } }] },
    { choices: [{ delta: {}, finish_reason: 'safety_hold' }] },
    DONE,
  ]), 'Zhipu GLM')
  assert.deepEqual(chunks.at(-1), {
    type: 'finish',
    reason: {
      kind: 'error',
      failure: { message: 'Zhipu GLM stopped with safety_hold', code: 'UNKNOWN_FINISH_REASON' },
    },
  })
})

test('translate accepts a repeated finish reason on the usage chunk', async () => {
  const chunks = await collect(eventStream([
    {
      choices: [{
        delta: {
          role: 'assistant',
          tool_calls: [{
            id: 'call_1',
            index: 0,
            type: 'function',
            function: { name: 'web-search', arguments: '{"queries":["tavily"]}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    },
    {
      choices: [{ delta: { content: '' }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
    },
    DONE,
  ]))

  assert.deepEqual(chunks.at(-2), {
    type: 'usage',
    usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
  })
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'tool-calls' } })
})

test('translate ignores empty finish reasons on intermediate chunks', async () => {
  const chunks = await collect(eventStream([
    { choices: [{ delta: { content: '你' }, finish_reason: '' }] },
    { choices: [{ delta: { content: '好' }, finish_reason: '' }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] },
    DONE,
  ]))

  assert.deepEqual(chunks, [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '你' },
    { type: 'text-delta', index: 0, text: '好' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '你好' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ])
})

test('providerInfo reports the configured provider label', () => {
  const adapter = new SeedAdapter({
    providerName: 'Zhipu GLM',
    options: () => connection,
    resolveApiKey: async () => 'test-key',
  })
  assert.deepEqual(adapter.providerInfo('zhipu'), { id: 'zhipu', name: 'Zhipu GLM' })
})

test('providerError classifies an Ark HTTP failure', () => {
  const error = providerError(
    { error: { type: 'invalid_request_error', code: 'InvalidParameter', message: 'bad request' } },
    400,
    new Headers({ 'x-request-id': 'req_1', 'retry-after': '2' }),
  )
  assert.equal(error.code, 'INVALID_REQUEST')
  assert.equal(error.failure.status, 400)
  assert.equal(error.failure.requestId, 'req_1')
  assert.equal(error.failure.providerRetryAfterMs, 2000)
})

test('adapter streams from the Ark endpoint with bearer auth', async () => {
  const originalFetch = globalThis.fetch
  let url: string | undefined
  let init: RequestInit | undefined
  globalThis.fetch = (async (input: RequestInfo | URL, options?: RequestInit) => {
    url = String(input)
    init = options
    const sse = [
      'data: {"choices":[{"delta":{"content":"hi"}}]}',
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}',
      'data: [DONE]',
      '',
    ].join('\n\n')
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  try {
    const adapter = new SeedAdapter({ options: () => connection, resolveApiKey: async () => 'test-key' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'seed',
      model: 'doubao-seed',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)

    assert.equal(url, 'https://ark.example.test/api/v3/chat/completions')
    assert.equal((init?.headers as Record<string, string>).authorization, 'Bearer test-key')
    assert.equal(JSON.parse(String(init?.body)).model, 'doubao-seed')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('adapter accepts a complete JSON completion when the gateway ignores stream', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => new Response(JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    model: 'doubao-seed',
    choices: [{
      index: 0,
      message: { role: 'assistant', content: 'full response' },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch
  try {
    const adapter = new SeedAdapter({ options: () => connection, resolveApiKey: async () => 'test-key' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'seed',
      model: 'doubao-seed',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)

    assert.deepEqual(chunks, [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'full response' },
      { type: 'block-end', index: 0, block: { type: 'text', text: 'full response' } },
      { type: 'usage', usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ])
  } finally {
    globalThis.fetch = originalFetch
  }
})

const RETRY_CONNECTION: SeedConnectionOptions = {
  ...connection,
  retryPolicy: resolveRetryPolicy({
    mode: 'normal',
    maxRetries: 1,
    backoff: { initialDelayMs: 10, maxDelayMs: 50, jitterRatio: 0 },
  }, 'llm-seed retry test'),
}

const STOP_STREAM = [
  'data: {"choices":[{"delta":{"content":"hi"}}]}',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
  'data: [DONE]',
  '',
].join('\n\n')

test('adapter retries a transport failure before any chunk is yielded', async () => {
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = (async () => {
    attempts += 1
    if (attempts === 1) throw new Error('fetch failed')
    return new Response(STOP_STREAM, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  try {
    const adapter = new SeedAdapter({ options: () => RETRY_CONNECTION, resolveApiKey: async () => 'test-key' })
    const chunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: 'seed',
      model: 'doubao-seed',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) chunks.push(chunk)

    assert.equal(attempts, 2, 'the failed request was retried once')
    assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'stop' } })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('adapter gives up after the retry budget is exhausted', async () => {
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = (async () => {
    attempts += 1
    throw new Error('fetch failed')
  }) as typeof fetch
  try {
    const adapter = new SeedAdapter({ options: () => RETRY_CONNECTION, resolveApiKey: async () => 'test-key' })
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream({
          provider: 'seed',
          model: 'doubao-seed',
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
        })) {
          // Drain the failing stream; the rejection surfaces from iteration.
        }
      },
      (error: LlmError) => error.code === 'TRANSPORT' && error.message.includes('transport failed'),
    )
    assert.equal(attempts, 2, 'maxRetries 1 issues exactly two requests')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('adapter does not retry after a chunk reached the consumer', async () => {
  const originalFetch = globalThis.fetch
  let attempts = 0
  globalThis.fetch = (async () => {
    attempts += 1
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'))
        // Error on a later tick so the piped chain delivers the frame before
        // the abort; failing inside start() drops the queued chunk entirely.
        setTimeout(() => controller.error(new Error('connection reset')), 20)
      },
    })
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  try {
    const adapter = new SeedAdapter({ options: () => RETRY_CONNECTION, resolveApiKey: async () => 'test-key' })
    const chunks: StreamChunk[] = []
    await assert.rejects(
      async () => {
        for await (const chunk of adapter.stream({
          provider: 'seed',
          model: 'doubao-seed',
          messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
        })) chunks.push(chunk)
      },
      (error: LlmError) => error.code === 'TRANSPORT',
    )
    assert.equal(attempts, 1, 'a mid-stream failure is never retried')
    assert.equal(chunks.some(chunk => chunk.type === 'text-delta'), true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('each model attempt is recorded to DSH_DIAG_FILE when the env var is set', async () => {
  const { mkdtempSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { tmpdir } = await import('node:os')
  const diagFile = join(mkdtempSync(join(tmpdir(), 'llm-seed-diag-')), 'dsh-diag.jsonl')
  process.env.DSH_DIAG_FILE = diagFile
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () => {
    throw new Error('fetch failed')
  }) as typeof fetch
  try {
    const adapter = new SeedAdapter({
      options: () => ({ ...connection, retryPolicy: resolveRetryPolicy({ mode: 'normal', maxRetries: 1 }, 'diag test') }),
      resolveApiKey: async () => 'test-key',
    })
    await assert.rejects(
      adapter.stream({
        provider: 'seed',
        model: 'doubao-seed',
        messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
      })[Symbol.asyncIterator]().next(),
      (error: LlmError) => error.code === 'TRANSPORT',
    )
    const lines = (await import('node:fs')).readFileSync(diagFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    assert.equal(lines[0]?.event, 'llm-start')
    assert.equal(lines[0]?.baseURL, connection.baseURL)
    assert.equal(typeof lines[0]?.proxyEnv?.httpsProxy, 'boolean')
    const errors = lines.filter(line => line.event === 'llm-attempt-error')
    assert.equal(errors.length, 2, 'maxRetries 1 records exactly two failed attempts')
    assert.deepEqual(errors.map(line => line.attempt), [1, 2])
    assert.equal(errors[0]?.code, 'RAW')
    assert.ok(errors[0]?.ms >= 0)
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_DIAG_FILE
  }
})
