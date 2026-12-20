import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { ToolCallId } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { bootProfile } from '../apps/cli/src/boot.ts'
import {
  WEB_FETCH_DUPLICATE_MESSAGE,
  WEB_FETCH_EMPTY_CONTENT_MESSAGE,
  WEB_FETCH_HOST_RETRY_MESSAGE,
  WEB_FETCH_RETRY_EXHAUSTED_MESSAGE,
} from '../packages/web/tool-web/src/fetch.ts'
import { isolateSessionDir } from './support/session-dir.ts'

interface CapturedRequest {
  readonly url: string
  readonly init: RequestInit
}

test('executes web-search through the model-facing tool pipeline', async () => {
  const previousApiKey = process.env.SERPER_API_KEY
  const previousFetch = globalThis.fetch
  const calls: CapturedRequest[] = []
  process.env.SERPER_API_KEY = 'serper-test'
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string'
      ? input
      : input instanceof URL ? input.href : input.url
    calls.push({ url, init: init ?? {} })
    return new Response(JSON.stringify({
      searchParameters: { q: 'Serper Search API', num: 5, engine: 'google' },
      organic: [{
        title: 'Serper Search',
        link: 'https://example.com/serper-search',
        snippet: 'Serper returns ranked Google web results for agents.',
        position: 1,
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
            arguments: JSON.stringify({ queries: ['Serper Search API'] }),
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
        assert.match(text, /Serper Search/)
        assert.match(text, /https:\/\/example\.com\/serper-search/)
        assert.match(text, /ranked Google web results/)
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
    if (previousApiKey === undefined) delete process.env.SERPER_API_KEY
    else process.env.SERPER_API_KEY = previousApiKey
  }

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'https://google.serper.dev/search')
  const headers = new Headers(calls[0]?.init.headers)
  assert.equal(headers.get('x-api-key'), 'serper-test')
  assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), {
    q: 'Serper Search API',
    num: 5,
  })
})

test('fails web-fetch when the extracted page text is too short', async () => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests += 1
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(
      '<!doctype html><html><head><title>App shell</title>'
      + `<script>${'x'.repeat(5000)}</script>`
      + '</head><body><div id="app"></div></body></html>',
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/shell`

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
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_fetch_shell'),
            name: 'web-fetch',
            arguments: JSON.stringify({ url, max_chars: 500 }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })

        const outcome = batch.results[0]?.result
        assert.ok(outcome !== undefined)
        assert.equal(outcome.isError, true)
        assert.equal(
          outcome.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
          JSON.stringify({ status: 'error', message: WEB_FETCH_EMPTY_CONTENT_MESSAGE }),
        )
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }

  assert.equal(requests, 1)
})

test('executes web-fetch through the model-facing tool pipeline', async () => {
  const requests: { url: string | undefined; userAgent: string | undefined }[] = []
  const server = createServer((request, response) => {
    requests.push({ url: request.url, userAgent: request.headers['user-agent'] })
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(
      '<!doctype html><html><body><h1>Example article</h1>'
      + '<p>Fetched by the local HTTP provider.</p>'
      + `<p>Requested path: ${request.url}</p>`
      + `<p>${'padding '.repeat(1000)}</p>`
      + '</body></html>',
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/article`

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
            arguments: JSON.stringify({ url }),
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
        assert.ok(text.includes(`Fetched ${url} (HTTP 200)`))
        assert.match(text, /# Example article/u)
        assert.match(text, /Fetched by the local HTTP provider/u)
        assert.ok(text.length <= 4000, 'the default per-call cap keeps one page from flooding context')
        assert.match(text, /Content truncated/u)

        const short = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_fetch_short'),
            name: 'web-fetch',
            arguments: JSON.stringify({ url: `${url}-mirror`, max_chars: 500 }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })
        const shortOutcome = short.results[0]?.result
        assert.ok(shortOutcome !== undefined)
        assert.equal(shortOutcome.isError, false)
        const shortText = shortOutcome.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        assert.ok(shortText.length <= 500, 'max_chars bounds the complete rendered output')
        assert.match(shortText, /Content truncated/u)
        assert.equal(
          (shortOutcome.meta as { truncated?: boolean } | undefined)?.truncated,
          true,
        )
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }

  assert.equal(requests.length, 2)
  assert.equal(requests[0]?.url, '/article')
  assert.match(requests[0]?.userAgent ?? '', /Chrome\/120/u)
  assert.equal(requests[1]?.url, '/article-mirror')
})

test('renders the article body even when the HTML source exceeds the output cap', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(
      '<!doctype html><html><head><title>Long head</title>'
      + `<script>${'x'.repeat(6000)}</script>`
      + '</head><body><h1>Real article</h1>'
      + `<p>${'这是正文内容，不会被源码截断丢弃。'.repeat(120)}</p><p>FINALMARKER</p></body></html>`,
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/long-article`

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
        const batch = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_fetch_long'),
            name: 'web-fetch',
            arguments: JSON.stringify({ url }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })

        const outcome = batch.results[0]?.result
        assert.ok(outcome !== undefined)
        assert.equal(outcome.isError, false, 'a real article behind a long head must not fail the sufficiency check')
        const text = outcome.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        assert.match(text, /# Real article/u)
        assert.ok(text.includes('FINALMARKER'), 'the source cap keeps the body reachable past the output cap')
        assert.ok(text.length <= 4000, 'the output cap still bounds the complete rendered text')
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }
})

test('rejects a second fetch of the same URL within one session', async () => {
  let requests = 0
  const server = createServer((_request, response) => {
    requests += 1
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(
      '<!doctype html><html><body><h1>Dedup article</h1>'
      + `<p>${'dedup padding '.repeat(400)}</p></body></html>`,
    )
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const url = `http://127.0.0.1:${address.port}/once`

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
        const call = (id: string) => ({
          type: 'tool-call' as const,
          id: ToolCallId(id),
          name: 'web-fetch',
          arguments: JSON.stringify({ url }),
        })

        const first = await ctx.tools.execute({
          calls: [call('call_web_fetch_first')],
          signal,
          agent: handle.agent,
          toolSet,
        })
        assert.equal(first.results[0]?.result.isError, false)
        const firstText = first.results[0]?.result.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n') ?? ''
        const nextOffset = /start_char=(\d+)/u.exec(firstText)?.[1]
        assert.ok(nextOffset !== undefined, `expected a continuation offset in: ${firstText}`)

        const second = await ctx.tools.execute({
          calls: [call('call_web_fetch_second')],
          signal,
          agent: handle.agent,
          toolSet,
        })
        const outcome = second.results[0]?.result
        assert.ok(outcome !== undefined)
        assert.equal(outcome.isError, true)
        assert.equal(
          outcome.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
          `Error: ${WEB_FETCH_DUPLICATE_MESSAGE}`,
        )

        const continued = await ctx.tools.execute({
          calls: [{
            type: 'tool-call',
            id: ToolCallId('call_web_fetch_continue'),
            name: 'web-fetch',
            arguments: JSON.stringify({ url, start_char: Number(nextOffset) }),
          }],
          signal,
          agent: handle.agent,
          toolSet,
        })
        const continuedOutcome = continued.results[0]?.result
        assert.ok(continuedOutcome !== undefined)
        assert.equal(continuedOutcome.isError, false, 'start_char continues the cached page')
        assert.equal(requests, 1, 'continuation does not refetch the page')
        const continuedText = continuedOutcome.content
          .filter(block => block.type === 'text')
          .map(block => block.text)
          .join('\n')
        assert.ok(!continuedText.includes('# Dedup article'), 'continuation starts after already-read text')
      } finally {
        toolSet.dispose()
      }

      const other = await ctx.agents.create({
        sessionId: SessionId(`dsh-${randomUUID()}`),
        agentOptions: { provider: 'deepseek', model: 'deepseek-flash' },
        meta: { cwd: process.cwd() },
      })
      try {
        const signal = new AbortController().signal
        const toolSet = await ctx.tools.resolve({
          agent: other.agent,
          modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
          signal,
        })
        try {
          const fresh = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: ToolCallId('call_web_fetch_fresh'),
              name: 'web-fetch',
              arguments: JSON.stringify({ url }),
            }],
            signal,
            agent: other.agent,
            toolSet,
          })
          assert.equal(fresh.results[0]?.result.isError, false, 'a new session may fetch the same URL again')
        } finally {
          toolSet.dispose()
        }
      } finally {
        await other.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }
})

test('retries a failed URL once and then refuses further attempts', async () => {
  const requests = new Map<string, number>()
  const shell = '<!doctype html><html><head><title>App shell</title>'
    + `<script>${'x'.repeat(5000)}</script></head><body><div id="app"></div></body></html>`
  const article = '<!doctype html><html><body><h1>Recovered article</h1>'
    + `<p>${'recovered padding '.repeat(400)}</p></body></html>`
  const server = createServer((request, response) => {
    const path = request.url ?? '/'
    const count = (requests.get(path) ?? 0) + 1
    requests.set(path, count)
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(path === '/flaky' && count > 1 ? article : shell)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`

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
        let calls = 0
        const fetchOnce = async (url: string) => {
          calls += 1
          const batch = await ctx.tools.execute({
            calls: [{
              type: 'tool-call',
              id: ToolCallId(`call_web_fetch_retry_${calls}`),
              name: 'web-fetch',
              arguments: JSON.stringify({ url, max_chars: 500 }),
            }],
            signal,
            agent: handle.agent,
            toolSet,
          })
          const outcome = batch.results[0]?.result
          assert.ok(outcome !== undefined)
          return {
            isError: outcome.isError,
            text: outcome.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
          }
        }

        const flaky = `${base}/flaky`
        assert.equal((await fetchOnce(flaky)).isError, true, 'the first thin page fails')
        assert.equal((await fetchOnce(flaky)).isError, false, 'one retry is allowed after a failure')
        assert.equal((await fetchOnce(flaky)).text, `Error: ${WEB_FETCH_DUPLICATE_MESSAGE}`)

        const down = `${base}/down`
        assert.equal((await fetchOnce(down)).isError, true)
        assert.equal((await fetchOnce(down)).isError, true)
        assert.equal((await fetchOnce(down)).text, `Error: ${WEB_FETCH_RETRY_EXHAUSTED_MESSAGE}`)
        assert.equal(requests.get('/down'), 2, 'the exhausted URL is not requested again')

        const other = `${base}/other`
        assert.equal((await fetchOnce(other)).text, `Error: ${WEB_FETCH_HOST_RETRY_MESSAGE}`)
        assert.equal(requests.get('/other'), undefined, 'other URLs on a failed domain are refused locally')
      } finally {
        toolSet.dispose()
      }
    } finally {
      await handle.dispose()
    }
  } finally {
    await ctx.fiber.dispose()
    restoreSessionDir()
    await new Promise<void>((resolve) => {
      server.closeAllConnections()
      server.close(() => resolve())
    })
  }
})
