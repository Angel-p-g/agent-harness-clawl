import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'
import { isolateSessionDir } from './support/session-dir.ts'

interface CapturedRequest {
  readonly url: string
  readonly init: RequestInit
}

test('executes web-search through the model-facing tool pipeline', async () => {
  const previousApiKey = process.env.TAVILY_API_KEY
  const previousFetch = globalThis.fetch
  const calls: CapturedRequest[] = []
  process.env.TAVILY_API_KEY = 'tvly-test'
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url
    calls.push({ url, init: init ?? {} })
    return new Response(JSON.stringify({
      results: [{
        title: 'Tavily Search',
        url: 'https://example.com/tavily-search',
        content: 'Tavily returns ranked web results for agents.',
        score: 0.9,
      }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const restoreSessionDir = isolateSessionDir()
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  try {
    const handle = await ctx.agents.create({
      sessionId: SessionId(`dsh-${randomUUID()}`),
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      meta: { cwd: process.cwd() },
    })
    try {
      const signal = new AbortController().signal
      const toolSet = await ctx.tools.resolve({
        agent: handle.agent,
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
        signal,
      })
      try {
        assert.ok(toolSet.view(handle.agent).has('web-search'))

        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_search'),
            name: 'web-search',
            arguments: JSON.stringify({ queries: ['Tavily Search API'] }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })

        const outcome = batch.results[0]?.result
        assert.ok(outcome !== undefined)
        assert.equal(outcome.isError, false)
        const text = outcome.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        assert.match(text, /Tavily Search/)
        assert.match(text, /https:\/\/example\.com\/tavily-search/)
        assert.match(text, /ranked web results/)
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    globalThis.fetch = previousFetch
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://api.tavily.com/search')
  const headers = new Headers(calls[0]?.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer tvly-test')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    query: 'Tavily Search API',
    max_results: 5,
    search_depth: 'basic',
    include_answer: false,
    include_raw_content: false,
    include_images: false,
  })
})

test('executes web-fetch through the model-facing tool pipeline', async () => {
  const previousApiKey = process.env.TAVILY_API_KEY
  const previousFetch = globalThis.fetch
  const calls: CapturedRequest[] = []
  process.env.TAVILY_API_KEY = 'tvly-test'
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url
    calls.push({ url, init: init ?? {} })
    return new Response(JSON.stringify({
      results: [{
        url: 'https://example.com/article',
        raw_content: '# Example article\n\nExtracted by Tavily.',
      }],
      failed_results: [],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

  const restoreSessionDir = isolateSessionDir()
  const { ctx } = await bootProfile({ profile: 'headless', home: false })
  try {
    const handle = await ctx.agents.create({
      sessionId: SessionId(`dsh-${randomUUID()}`),
      agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
      meta: { cwd: process.cwd() },
    })
    try {
      const signal = new AbortController().signal
      const toolSet = await ctx.tools.resolve({
        agent: handle.agent,
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
        signal,
      })
      try {
        assert.ok(toolSet.view(handle.agent).has('web-fetch'))

        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_fetch'),
            name: 'web-fetch',
            arguments: JSON.stringify({ url: 'https://example.com/article' }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })

        const outcome = batch.results[0]?.result
        assert.ok(outcome !== undefined)
        assert.equal(outcome.isError, false)
        const text = outcome.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        assert.match(text, /Fetched https:\/\/example\.com\/article \(HTTP 200\)/)
        assert.match(text, /Example article/)
        assert.match(text, /Extracted by Tavily/)
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    globalThis.fetch = previousFetch
    if (previousApiKey === undefined) delete process.env.TAVILY_API_KEY
    else process.env.TAVILY_API_KEY = previousApiKey
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://api.tavily.com/extract')
  const headers = new Headers(calls[0]?.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer tvly-test')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    urls: ['https://example.com/article'],
    extract_depth: 'basic',
    format: 'markdown',
    include_images: false,
  })
})
