import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { createLaunchEnvironmentSnapshot } from '@dsh-mini/launch-environment'
import { WebError } from '@dsh-mini/web'
import type { WebSearchProvider } from '@dsh-mini/web'
import {
  TavilySearchProvider,
  TAVILY_SEARCH_DEFAULT_BASE_URL,
  TAVILY_SEARCH_PROVIDER_ID,
} from '../packages/web/web-search-tavily/src/provider.ts'
import type {
  TavilySearchProviderOptions,
} from '../packages/web/web-search-tavily/src/provider.ts'
import { apply } from '../packages/web/web-search-tavily/src/index.ts'
import type { Config } from '../packages/web/web-search-tavily/src/index.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<TavilySearchProviderOptions> = {},
): TavilySearchProvider {
  return new TavilySearchProvider(() => ({
    baseURL: TAVILY_SEARCH_DEFAULT_BASE_URL,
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

function registeredProvider(ctx: Context): WebSearchProvider {
  const registered: WebSearchProvider[] = []
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'TAVILY_API_KEY' },
    baseURL: { get: () => TAVILY_SEARCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
  } as unknown as Config
  ;(ctx as unknown as { web: { registerSearchProvider(provider: WebSearchProvider): () => void } })
    .web = { registerSearchProvider: (provider) => { registered.push(provider); return () => {} } }
  apply(ctx, config)
  const provider = registered[0]
  assert.ok(provider !== undefined)
  return provider
}

test('maps a complete Tavily response to normalized sources', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({
        query: 'Tavily Search API',
        answer: null,
        results: [{
          title: 'Tavily Search',
          url: 'https://example.com/tavily-search',
          content: 'Tavily returns ranked search results for agents.',
          score: 0.91,
          raw_content: null,
          published_date: 'Tue, 11 Mar 2025 17:00:00 GMT',
        }],
      })
    },
  })

  const result = await provider.search({ query: 'Tavily Search API', maxResults: 5 })

  assert.deepEqual(result, {
    sources: [{
      url: 'https://example.com/tavily-search',
      title: 'Tavily Search',
      summary: 'Tavily returns ranked search results for agents.',
      publishedAt: '2025-03-11T17:00:00.000Z',
    }],
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${TAVILY_SEARCH_DEFAULT_BASE_URL}/search`)
  assert.deepEqual(requestBody(call), {
    query: 'Tavily Search API',
    max_results: 5,
    search_depth: 'basic',
    include_answer: false,
    include_raw_content: false,
    include_images: false,
  })
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer tvly-test')
  assert.equal(headers.get('content-type'), 'application/json')
})

test('exposes a provider-generated answer as content when present', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async () => jsonResponse({
      answer: 'Tavily is a search API for LLM agents.',
      results: [{ url: 'https://example.com/a', content: 'result text' }],
    }),
  })

  const result = await provider.search({ query: 'q' })

  assert.equal(result.content, 'Tavily is a search API for LLM agents.')
  assert.deepEqual(result.sources, [{
    url: 'https://example.com/a',
    summary: 'result text',
  }])
})

test('omits absent optional fields instead of inventing them', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async () => jsonResponse({
      results: [{
        url: 'https://example.com/a',
        title: null,
        content: '',
        published_date: 'not a date',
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
    apiKey: 'tvly-test',
    fetch: async () => jsonResponse({ results: [] }),
  })

  const result = await provider.search({ query: 'nothing matches' })

  assert.deepEqual(result, { sources: [], truncated: false })
})

test('maps maxResults to a clamped max_results and defaults to 10', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({ results: [] })
    },
  })

  await provider.search({ query: 'default' })
  await provider.search({ query: 'zero', maxResults: 0 })
  await provider.search({ query: 'large', maxResults: 100 })
  await provider.search({ query: 'fraction', maxResults: 5.9 })

  assert.deepEqual(calls.map(call => requestBody(call).max_results), [10, 1, 20, 5])
})

test('deduplicates results by URL and keeps the first occurrence', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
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
    apiKey: 'tvly-secret',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ detail: { error: 'Unauthorized: missing or invalid API key.' } }, 401)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.equal(error.fallbackable, true)
    assert.match(error.message, /HTTP 401/)
    assert.match(error.message, /rejected/)
    assert.match(error.message, /TAVILY_API_KEY/)
    assert.doesNotMatch(error.message, /tvly-secret/)
    return true
  })
  assert.equal(calls, 1)
})

test('rejects a 400 without retrying or falling back', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ detail: { error: 'Invalid search depth.' } }, 400)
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

test('rejects a 422 validation error without retrying or falling back', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({
        detail: [{ loc: ['body', 'query'], msg: 'Input should be a valid string', type: 'string_type' }],
      }, 422)
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.fallbackable, false)
    assert.match(error.message, /Input should be a valid string/)
    return true
  })
  assert.equal(calls, 1)
})

test('marks an oversized request as non-fallbackable', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ detail: { error: 'request body too large' } }, 413)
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
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      if (calls === 1) {
        return jsonResponse(
          { detail: { error: 'Your request has been blocked due to excessive requests.' } },
          429,
          { 'retry-after': '0' },
        )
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
    apiKey: 'tvly-test',
    maxRetries: 1,
    fetch: async () => {
      calls++
      return jsonResponse({ detail: { error: 'Internal Server Error' } }, 500)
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
    apiKey: 'tvly-test',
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
    apiKey: 'tvly-test',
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

test('times out without aborting the request and drains its late response', async () => {
  let calls = 0
  let requestSignal: AbortSignal | null | undefined
  let lateBody: Response | undefined
  const late = Promise.withResolvers<Response>()
  const provider = makeProvider({
    apiKey: 'tvly-test',
    timeoutMs: 20,
    maxRetries: 2,
    fetch: async (_endpoint, init) => {
      calls++
      requestSignal = init.signal
      return late.promise
    },
  })

  await assert.rejects(provider.search({ query: 'q' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /timed out after 20ms/u)
    return true
  })
  assert.equal(calls, 1)
  assert.equal(requestSignal?.aborted ?? false, false)

  lateBody = jsonResponse({ results: [] })
  late.resolve(lateBody)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(lateBody.bodyUsed, true)
})

test('a search timeout reports the configured budget', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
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
    apiKey: 'tvly-test',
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
    apiKey: 'tvly-test',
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
    assert.match(error.message, /TAVILY_API_KEY/)
    return true
  })
  assert.equal(calls, 0)
})

test('available checks local configuration without a network call', () => {
  assert.equal(makeProvider({ apiKey: 'tvly-test' }).available(), true)
  assert.equal(makeProvider({ resolveApiKey: async () => 'tvly-test' }).available(), true)
  assert.equal(makeProvider().available(), false)
  assert.equal(makeProvider({ apiKey: 'tvly-test', baseURL: 'not a url' }).available(), false)
})

test('apply registers a ready provider with the expected identity', async () => {
  const ctx = {
    get: () => undefined,
  } as unknown as Context
  const provider = registeredProvider(ctx)

  assert.equal(provider.id, TAVILY_SEARCH_PROVIDER_ID)
  assert.equal(provider.title, 'Tavily Search')
  assert.equal(provider.available(), true)
})

test('apply reports not ready when the credential store has no key', async () => {
  const ctx = {
    get: (key: string) => key === 'credentials'
      ? { describe: async () => ({ configured: false }) }
      : undefined,
  } as unknown as Context
  const provider = registeredProvider(ctx)

  assert.equal(await provider.ready?.(undefined), false)
})

test('reads TAVILY_API_KEY from the launch environment and uses it for search', async () => {
  const snapshot = createLaunchEnvironmentSnapshot([{
    source: 'project-env',
    values: { TAVILY_API_KEY: 'tvly-from-env' },
  }])
  const calls: CapturedRequest[] = []
  let provider: WebSearchProvider | undefined
  const ctx = {
    get: (key: string) => key === 'launchEnvironment' ? snapshot : undefined,
  } as unknown as Context
  ;(ctx as unknown as { web: { registerSearchProvider(value: WebSearchProvider): () => void } }).web = {
    registerSearchProvider: (value) => {
      provider = value
      return () => {}
    },
  }
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'TAVILY_API_KEY' },
    baseURL: { get: () => TAVILY_SEARCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 0 },
  } as unknown as Config
  apply(ctx, config)

  assert.ok(provider !== undefined)
  assert.equal(await provider.ready?.(undefined), true)

  const previousFetch = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    calls.push({
      endpoint: typeof input === 'string'
        ? input
        : input instanceof URL ? input.href : input.url,
      init: init ?? {},
    })
    return jsonResponse({ results: [{ url: 'https://example.com/tavily' }] })
  }
  try {
    const result = await provider.search({ query: 'q', maxResults: 1 })
    assert.deepEqual(result.sources, [{ url: 'https://example.com/tavily' }])
  } finally {
    globalThis.fetch = previousFetch
  }

  const headers = new Headers(calls[0]?.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer tvly-from-env')
})
