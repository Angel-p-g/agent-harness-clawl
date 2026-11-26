import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { WebError } from '@dsh-mini/web'
import type { WebSearchProvider } from '@dsh-mini/web'
import {
  DeepSeekSearchApiProvider,
  DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
} from '../packages/web/web-search-deepseek-api/src/provider.ts'
import type {
  DeepSeekSearchApiProviderOptions,
} from '../packages/web/web-search-deepseek-api/src/provider.ts'
import { apply } from '../packages/web/web-search-deepseek-api/src/index.ts'
import type { Config } from '../packages/web/web-search-deepseek-api/src/index.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<DeepSeekSearchApiProviderOptions> = {},
): DeepSeekSearchApiProvider {
  return new DeepSeekSearchApiProvider(() => ({
    baseURL: DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL,
    timeoutMs: 1_000,
    maxRetries: 0,
    sleep: async () => {},
    ...overrides,
  }))
}

function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function requestBody(call: CapturedRequest): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

test('maps a complete Search API response to normalized sources', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({
        results: [{
          rerank_score: 2.4,
          title: 'DeepSeek V4 模型发布',
          url: 'https://example.com/deepseek-v4',
          snippet: '短摘要',
          summary: '长摘要',
          content: '',
          site_name: 'Example News',
          site_icon: 'https://example.com/favicon.ico',
          date: '2026-06-01T00:00:00+00:00',
          authority: 3,
        }],
      })
    },
  })

  const result = await provider.search({ query: 'DeepSeek V4', maxResults: 5 })

  assert.deepEqual(result, {
    sources: [{
      url: 'https://example.com/deepseek-v4',
      title: 'DeepSeek V4 模型发布',
      snippet: '短摘要',
      summary: '长摘要',
      publishedAt: '2026-06-01T00:00:00+00:00',
    }],
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL}/v1/tools/search`)
  assert.deepEqual(requestBody(call), {
    query: 'DeepSeek V4',
    count: 5,
    need_content: false,
  })
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer sk-test')
  assert.equal(headers.get('content-type'), 'application/json')
})

test('omits absent optional fields instead of inventing them', async () => {
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async () => jsonResponse({
      results: [{
        url: 'https://example.com/a',
        title: null,
        snippet: '',
        summary: null,
        date: null,
      }],
    }),
  })

  const result = await provider.search({ query: 'q' })

  assert.deepEqual(result, {
    sources: [{ url: 'https://example.com/a' }],
    truncated: false,
  })
})

test('treats an empty results array as a successful empty search', async () => {
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async () => jsonResponse({ results: [] }),
  })

  const result = await provider.search({ query: 'nothing matches' })

  assert.deepEqual(result, { sources: [], truncated: false })
})

test('maps maxResults to a clamped count and defaults to 10', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({ results: [] })
    },
  })

  await provider.search({ query: 'default' })
  await provider.search({ query: 'zero', maxResults: 0 })
  await provider.search({ query: 'large', maxResults: 100 })
  await provider.search({ query: 'fraction', maxResults: 5.9 })

  assert.deepEqual(calls.map(call => requestBody(call).count), [10, 1, 50, 5])
})

test('deduplicates results by URL and keeps the first occurrence', async () => {
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async () => jsonResponse({
      results: [
        { url: 'https://example.com/a', title: 'first' },
        { url: 'https://example.com/a', title: 'second' },
        { url: '', title: 'missing url' },
      ],
    }),
  })

  const result = await provider.search({ query: 'q' })

  assert.deepEqual(result, {
    sources: [{ url: 'https://example.com/a', title: 'first' }],
    truncated: false,
  })
})

test('rejects a 401 without retrying and does not leak the key', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-secret',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ error: { message: 'invalid api key' } }, 401)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.equal(error.fallbackable, true)
    assert.match(error.message, /HTTP 401/)
    assert.match(error.message, /rejected/)
    assert.doesNotMatch(error.message, /sk-secret/)
    return true
  })
  assert.equal(calls, 1)
})

test('rejects a 402 without retrying and explains the balance problem', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ error: { message: 'insufficient balance' } }, 402)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /insufficient balance/i)
    return true
  })
  assert.equal(calls, 1)
})

test('rejects a 400 without retrying', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ error: { message: "'count' must be between 1 and 50" } }, 400)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.fallbackable, false)
    assert.match(error.message, /HTTP 400/)
    return true
  })
  assert.equal(calls, 1)
})

test('marks an oversized request as non-fallbackable', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ error: { message: 'request body too large' } }, 413)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.fallbackable, false)
    assert.match(error.message, /HTTP 413/)
    assert.match(error.message, /too large/)
    return true
  })
  assert.equal(calls, 1)
})

test('retries a 429 and succeeds on the next attempt', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      if (calls === 1) {
        return jsonResponse({ error: { message: 'rate limited' } }, 429, { 'retry-after': '0' })
      }
      return jsonResponse({ results: [{ url: 'https://example.com/a' }] })
    },
  })

  const result = await provider.search({ query: 'q' })

  assert.equal(calls, 2)
  assert.deepEqual(result.sources, [{ url: 'https://example.com/a' }])
})

test('retries a 5xx up to maxRetries and then reports the status', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 1,
    fetch: async () => {
      calls++
      return jsonResponse({ error: { message: 'server error' } }, 500)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /HTTP 500/)
    return true
  })
  assert.equal(calls, 2)
})

test('an already-cancelled search never dispatches a request', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    fetch: async () => {
      calls++
      return jsonResponse({ results: [] })
    },
  })
  const controller = new AbortController()
  controller.abort(new Error('stop'))

  await assert.rejects(provider.search({ query: 'q' }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.equal(calls, 0)
})

test('cancelling an in-flight request surfaces WEB_ABORTED', async () => {
  const started = Promise.withResolvers<void>()
  const provider = makeProvider({
    apiKey: 'sk-test',
    timeoutMs: 5_000,
    fetch: (_endpoint, init) => new Promise<Response>((_resolve, reject) => {
      started.resolve()
      init.signal?.addEventListener('abort', () => {
        reject(new DOMException('aborted', 'AbortError'))
      }, { once: true })
    }),
  })
  const controller = new AbortController()

  const pending = provider.search({ query: 'q' }, controller.signal)
  await started.promise
  controller.abort()

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
})

test('a search timeout reports the configured budget', async () => {
  const provider = makeProvider({
    apiKey: 'sk-test',
    timeoutMs: 10,
    fetch: (_endpoint, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason)
      }, { once: true })
    }),
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /timed out after 10ms/)
    return true
  })
})

test('rejects malformed JSON without retrying', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return new Response('not json', { status: 200 })
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /unprocessable response body/)
    return true
  })
  assert.equal(calls, 1)
})

test('rejects a response whose results field is not an array', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'sk-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ results: {} })
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /no results array/)
    return true
  })
  assert.equal(calls, 1)
})

test('reports a missing credential without dispatching a request', async () => {
  let calls = 0
  const provider = makeProvider({
    resolveApiKey: async () => undefined,
    fetch: async () => {
      calls++
      return jsonResponse({ results: [] })
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_CREDENTIAL_MISSING')
    assert.match(error.message, /DEEPSEEK_API_KEY/)
    return true
  })
  assert.equal(calls, 0)
})

test('available checks local configuration without a network call', () => {
  assert.equal(makeProvider({ apiKey: 'sk-test' }).available(), true)
  assert.equal(makeProvider({ resolveApiKey: async () => 'sk-test' }).available(), true)
  assert.equal(makeProvider().available(), false)
  assert.equal(makeProvider({ apiKey: 'sk-test', baseURL: 'not a url' }).available(), false)
})

test('apply registers a ready provider with the expected identity', async () => {
  const registered: WebSearchProvider[] = []
  const ctx = {
    get: () => undefined,
    web: {
      registerSearchProvider: (provider: WebSearchProvider) => {
        registered.push(provider)
        return () => {}
      },
    },
  } as unknown as Context
  const config = {
    apiKey: { get: () => 'sk-test' },
    apiKeyEnv: { get: () => 'DEEPSEEK_API_KEY' },
    baseURL: { get: () => DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
  } as unknown as Config

  apply(ctx, config)

  const provider = registered[0]
  assert.ok(provider !== undefined)
  assert.equal(provider.id, DEEPSEEK_SEARCH_API_PROVIDER_ID)
  assert.equal(provider.title, 'DeepSeek Search API')
  assert.equal(provider.available(), true)
  assert.equal(await provider.ready?.(undefined), true)
})

test('apply reports not ready when the credential store has no key', async () => {
  const registered: WebSearchProvider[] = []
  const ctx = {
    get: (key: string) => key === 'credentials'
      ? { describe: async () => ({ configured: false }) }
      : undefined,
    web: {
      registerSearchProvider: (provider: WebSearchProvider) => {
        registered.push(provider)
        return () => {}
      },
    },
  } as unknown as Context
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'DEEPSEEK_API_KEY' },
    baseURL: { get: () => DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
  } as unknown as Config

  apply(ctx, config)

  const provider = registered[0]
  assert.ok(provider !== undefined)
  assert.equal(await provider.ready?.(undefined), false)
})
