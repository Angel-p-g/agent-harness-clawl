import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'

interface CapturedRequest {
  readonly url: string
  readonly init: RequestInit
}

test('executes web-search through the model-facing tool pipeline', async () => {
  const previousApiKey = process.env.DEEPSEEK_API_KEY
  const previousFetch = globalThis.fetch
  const calls: CapturedRequest[] = []
  process.env.DEEPSEEK_API_KEY = 'sk-test'
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url
    calls.push({ url, init: init ?? {} })
    return new Response(JSON.stringify({
      results: [{
        title: 'DeepSeek Search API',
        url: 'https://example.com/deepseek-search',
        snippet: 'Search API documentation',
        summary: 'The DeepSeek Search API returns ranked web results.',
        date: '2026-11-26T00:00:00+00:00',
      }],
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }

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
            arguments: JSON.stringify({ queries: ['DeepSeek Search API'] }),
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
        assert.match(text, /DeepSeek Search API/)
        assert.match(text, /https:\/\/example\.com\/deepseek-search/)
        assert.match(text, /ranked web results/)
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    globalThis.fetch = previousFetch
    if (previousApiKey === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = previousApiKey
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://api.deepseek.com/v1/tools/search')
  const headers = new Headers(calls[0]?.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer sk-test')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    query: 'DeepSeek Search API',
    count: 5,
    need_content: false,
  })
})
