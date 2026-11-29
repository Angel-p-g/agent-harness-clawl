import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { createLaunchEnvironmentSnapshot } from '@dsh-mini/launch-environment'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider } from '@dsh-mini/web'
import {
  TavilyFetchProvider,
  TAVILY_FETCH_DEFAULT_BASE_URL,
  TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH,
  TAVILY_FETCH_DEFAULT_FORMAT,
  TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  TAVILY_FETCH_PROVIDER_ID,
} from '../packages/web/web-fetch-tavily/src/provider.ts'
import type { TavilyFetchProviderOptions } from '../packages/web/web-fetch-tavily/src/provider.ts'
import { apply } from '../packages/web/web-fetch-tavily/src/index.ts'
import type { Config } from '../packages/web/web-fetch-tavily/src/index.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<TavilyFetchProviderOptions> = {},
): TavilyFetchProvider {
  return new TavilyFetchProvider(() => ({
    baseURL: TAVILY_FETCH_DEFAULT_BASE_URL,
    timeoutMs: 1_000,
    maxRetries: 0,
    maxContentChars: TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS,
    extractDepth: TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH,
    format: TAVILY_FETCH_DEFAULT_FORMAT,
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

function registeredProvider(ctx: Context): WebFetchProvider {
  const registered: WebFetchProvider[] = []
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'TAVILY_API_KEY' },
    baseURL: { get: () => TAVILY_FETCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
    maxContentChars: { get: () => TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS },
    extractDepth: { get: () => TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH },
    format: { get: () => TAVILY_FETCH_DEFAULT_FORMAT },
  } as unknown as Config
  ;(ctx as unknown as { web: { registerFetchProvider(provider: WebFetchProvider): () => void } })
    .web = { registerFetchProvider: (provider) => { registered.push(provider); return () => {} } }
  apply(ctx, config)
  const provider = registered[0]
  assert.ok(provider !== undefined)
  return provider
}

test('maps a complete Tavily Extract response to a text body', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({
        results: [{
          url: 'https://example.com/article',
          title: 'Example',
          raw_content: '# Heading\n\nExtracted body.',
          images: [],
        }],
        failed_results: [],
        response_time: 0.1,
        request_id: 'req_1',
      })
    },
  })

  const result = await provider.fetch({ url: 'https://example.com/article' })

  assert.deepEqual(result, {
    url: 'https://example.com/article',
    statusCode: 200,
    body: { kind: 'text', content: '# Heading\n\nExtracted body.' },
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${TAVILY_FETCH_DEFAULT_BASE_URL}/extract`)
  assert.deepEqual(requestBody(call), {
    urls: ['https://example.com/article'],
    extract_depth: 'basic',
    format: 'markdown',
    include_images: false,
  })
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer tvly-test')
  assert.equal(headers.get('content-type'), 'application/json')
})

test('forwards configured extract depth and output format', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'tvly-test',
    extractDepth: 'advanced',
    format: 'text',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({ results: [{ url: 'https://example.com/a', raw_content: 'body' }] })
    },
  })

  await provider.fetch({ url: 'https://example.com/a' })

  assert.deepEqual(requestBody(calls[0]!), {
    urls: ['https://example.com/a'],
    extract_depth: 'advanced',
    format: 'text',
    include_images: false,
  })
})

test('caps extracted content and marks the result truncated', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    maxContentChars: 5,
    fetch: async () => jsonResponse({
      results: [{ url: 'https://example.com/a', raw_content: '0123456789' }],
    }),
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.deepEqual(result.body, { kind: 'text', content: '01234' })
  assert.equal(result.truncated, true)
})

test('reports a per-URL failure from failed_results', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => jsonResponse({
      results: [],
      failed_results: [{ url: 'https://example.com/missing', error: 'Failed to fetch url' }],
    }),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/missing' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /Failed to fetch url/)
    assert.equal(error.fallbackable, false)
    return true
  })
})

test('reports an empty successful response as a provider error', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async () => jsonResponse({ results: [], failed_results: [] }),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /no extracted content/)
    return true
  })
})

test('rejects invalid and oversized URLs before dispatch', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'tvly-test',
    fetch: async () => {
      calls++
      return jsonResponse({ results: [] })
    },
  })

  await assert.rejects(provider.fetch({ url: 'ftp://example.com/file' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_INVALID_URL')
    return true
  })
  await assert.rejects(provider.fetch({ url: `https://example.com/${'a'.repeat(3_000)}` }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_INVALID_URL')
    return true
  })
  assert.equal(calls, 0)
})

test('rejects a 401 without retrying and does not leak the key', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'tvly-secret',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse({ detail: { error: 'Unauthorized' } }, 401)
    },
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /HTTP 401/)
    assert.match(error.message, /TAVILY_API_KEY/)
    assert.doesNotMatch(error.message, /tvly-secret/)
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
        return jsonResponse({ detail: { error: 'rate limited' } }, 429, { 'retry-after': '0' })
      }
      return jsonResponse({ results: [{ url: 'https://example.com/a', raw_content: 'body' }] })
    },
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.equal(calls, 2)
  assert.equal(result.body.content, 'body')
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

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /HTTP 500/)
    return true
  })
  assert.equal(calls, 2)
})

test('an already-cancelled fetch never dispatches a request', async () => {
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

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.equal(calls, 0)
})

test('a fetch timeout reports the configured budget', async () => {
  const provider = makeProvider({
    apiKey: 'tvly-test',
    timeoutMs: 10,
    fetch: (_endpoint, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => {
        reject(init.signal?.reason)
      }, { once: true })
    }),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_FETCH_TIMEOUT')
    assert.match(error.message, /timed out after 10ms/)
    return true
  })
})

test('rejects malformed JSON and a non-array results field without retrying', async () => {
  let calls = 0
  const malformed = makeProvider({
    apiKey: 'tvly-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return new Response('not json', { status: 200 })
    },
  })
  await assert.rejects(malformed.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /unprocessable response body/)
    return true
  })
  assert.equal(calls, 1)

  const wrongShape = makeProvider({
    apiKey: 'tvly-test',
    fetch: async () => jsonResponse({ results: {} }),
  })
  await assert.rejects(wrongShape.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /no results array/)
    return true
  })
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

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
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
  assert.equal(makeProvider({ apiKey: 'tvly-test', maxContentChars: 0 }).available(), false)
})

test('apply registers a ready provider with the expected identity', async () => {
  const ctx = {
    get: () => undefined,
  } as unknown as Context
  const provider = registeredProvider(ctx)

  assert.equal(provider.id, TAVILY_FETCH_PROVIDER_ID)
  assert.equal(provider.title, 'Tavily Extract')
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

test('reads TAVILY_API_KEY from the launch environment and uses it for fetch', async () => {
  const snapshot = createLaunchEnvironmentSnapshot([{
    source: 'project-env',
    values: { TAVILY_API_KEY: 'tvly-from-env' },
  }])
  const calls: CapturedRequest[] = []
  let provider: WebFetchProvider | undefined
  const ctx = {
    get: (key: string) => key === 'launchEnvironment' ? snapshot : undefined,
  } as unknown as Context
  ;(ctx as unknown as { web: { registerFetchProvider(value: WebFetchProvider): () => void } }).web = {
    registerFetchProvider: (value) => {
      provider = value
      return () => {}
    },
  }
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'TAVILY_API_KEY' },
    baseURL: { get: () => TAVILY_FETCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 0 },
    maxContentChars: { get: () => TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS },
    extractDepth: { get: () => TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH },
    format: { get: () => TAVILY_FETCH_DEFAULT_FORMAT },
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
    return jsonResponse({ results: [{ url: 'https://example.com/env', raw_content: 'from env' }] })
  }
  try {
    const result = await provider.fetch({ url: 'https://example.com/env' })
    assert.equal(result.body.content, 'from env')
  } finally {
    globalThis.fetch = previousFetch
  }

  assert.equal(calls.length, 1)
  assert.equal(new Headers(calls[0]?.init.headers).get('authorization'), 'Bearer tvly-from-env')
})
