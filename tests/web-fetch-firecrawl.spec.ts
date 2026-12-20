import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider } from '@dsh-mini/web'
import {
  FIRECRAWL_FETCH_DEFAULT_BASE_URL,
  FIRECRAWL_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  FIRECRAWL_FETCH_PROVIDER_ID,
  FirecrawlFetchProvider,
} from '../packages/web/web-fetch-firecrawl/src/provider.ts'
import type { FirecrawlFetchProviderOptions } from '../packages/web/web-fetch-firecrawl/src/provider.ts'
import { apply } from '../packages/web/web-fetch-firecrawl/src/index.ts'
import type { Config } from '../packages/web/web-fetch-firecrawl/src/index.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<FirecrawlFetchProviderOptions> = {},
): FirecrawlFetchProvider {
  return new FirecrawlFetchProvider(() => ({
    baseURL: FIRECRAWL_FETCH_DEFAULT_BASE_URL,
    timeoutMs: 1_000,
    maxRetries: 0,
    maxContentChars: FIRECRAWL_FETCH_DEFAULT_MAX_CONTENT_CHARS,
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

function scrapeResponse(markdown: string | null, statusCode?: number): unknown {
  return {
    success: true,
    data: {
      markdown,
      metadata: {
        title: 'Example',
        sourceURL: 'https://example.com/a',
        url: 'https://example.com/a',
        ...statusCode === undefined ? {} : { statusCode },
        creditsUsed: 1,
      },
    },
  }
}

function requestBody(call: CapturedRequest): Record<string, unknown> {
  return JSON.parse(String(call.init.body)) as Record<string, unknown>
}

function registeredProvider(ctx: Context): WebFetchProvider {
  const registered: WebFetchProvider[] = []
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'FIRECRAWL_API_KEY' },
    baseURL: { get: () => FIRECRAWL_FETCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
    maxContentChars: { get: () => FIRECRAWL_FETCH_DEFAULT_MAX_CONTENT_CHARS },
  } as unknown as Config
  ;(ctx as unknown as { web: { registerFetchProvider(provider: WebFetchProvider): () => void } })
    .web = { registerFetchProvider: (provider) => { registered.push(provider); return () => {} } }
  apply(ctx, config)
  const provider = registered[0]
  assert.ok(provider !== undefined)
  return provider
}

test('maps a complete Firecrawl Scrape response to a text body', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'fc-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse(scrapeResponse('# Heading\n\nScraped body.', 200))
    },
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.deepEqual(result, {
    url: 'https://example.com/a',
    statusCode: 200,
    body: { kind: 'text', content: '# Heading\n\nScraped body.' },
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${FIRECRAWL_FETCH_DEFAULT_BASE_URL}/v2/scrape`)
  assert.deepEqual(requestBody(call), {
    url: 'https://example.com/a',
    formats: ['markdown'],
  })
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('authorization'), 'Bearer fc-test')
  assert.equal(headers.get('content-type'), 'application/json')
})

test('caps scraped content and marks the result truncated', async () => {
  const provider = makeProvider({
    apiKey: 'fc-test',
    maxContentChars: 5,
    fetch: async () => jsonResponse(scrapeResponse('0123456789')),
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.deepEqual(result.body, { kind: 'text', content: '01234' })
  assert.equal(result.truncated, true)
})

test('surfaces the target origin status from metadata', async () => {
  const provider = makeProvider({
    apiKey: 'fc-test',
    fetch: async () => jsonResponse(scrapeResponse('body', 203)),
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.equal(result.statusCode, 203)
})

test('reports a 200 envelope with success false as a fallbackable error', async () => {
  const provider = makeProvider({
    apiKey: 'fc-test',
    maxRetries: 2,
    fetch: async () => jsonResponse({
      success: false,
      error: 'This URL appears to be blocked',
      code: 'SCRAPE_BLOCKED',
    }),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/blocked' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /This URL appears to be blocked/)
    assert.equal(error.fallbackable, true)
    return true
  })
})

test('reports a 200 envelope with an upstream 4xx as a fallbackable error', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'fc-test',
    maxRetries: 2,
    fetch: async () => {
      calls++
      return jsonResponse(scrapeResponse(null, 404))
    },
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/missing' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /HTTP 404/)
    assert.equal(error.fallbackable, true)
    return true
  })
  assert.equal(calls, 1)
})

test('reports an empty markdown body as a provider error', async () => {
  const provider = makeProvider({
    apiKey: 'fc-test',
    fetch: async () => jsonResponse({ success: true, data: { markdown: '' } }),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /no markdown content was returned/)
    return true
  })
})

test('rejects invalid and oversized URLs before dispatch', async () => {
  let calls = 0
  const provider = makeProvider({
    apiKey: 'fc-test',
    fetch: async () => {
      calls++
      return jsonResponse(scrapeResponse('body'))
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

test('reports a 402 credit exhaustion as a fallbackable error', async () => {
  const provider = makeProvider({
    apiKey: 'fc-test',
    maxRetries: 2,
    fetch: async () => jsonResponse({ success: false, error: 'Payment Required' }, 402),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.match(error.message, /credits/)
    assert.equal(error.fallbackable, true)
    return true
  })
})

test('times out without aborting the request and drains its late response', async () => {
  let calls = 0
  let requestSignal: AbortSignal | null | undefined
  let lateBody: Response | undefined
  const late = Promise.withResolvers<Response>()
  const provider = makeProvider({
    apiKey: 'fc-test',
    timeoutMs: 20,
    maxRetries: 2,
    fetch: async (_endpoint, init) => {
      calls++
      requestSignal = init.signal
      return late.promise
    },
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_FETCH_TIMEOUT')
    assert.match(error.message, /20ms/)
    return true
  })
  assert.equal(calls, 1)
  assert.equal(requestSignal?.aborted ?? false, false)

  lateBody = jsonResponse(scrapeResponse('late body'))
  late.resolve(lateBody)
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(lateBody.bodyUsed, true)
})

test('aborts the request when the caller cancels', async () => {
  let requestSignal: AbortSignal | null | undefined
  const started = Promise.withResolvers<void>()
  const provider = makeProvider({
    apiKey: 'fc-test',
    timeoutMs: 1_000,
    fetch: async (_endpoint, init) => {
      requestSignal = init.signal
      started.resolve()
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'))
        }, { once: true })
      })
    },
  })
  const controller = new AbortController()
  const pending = provider.fetch({ url: 'https://example.com/a' }, controller.signal)
  await started.promise
  controller.abort(new Error('stop'))

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.equal(requestSignal?.aborted, true)
})

test('apply registers a ready provider with the expected identity', async () => {
  const ctx = {
    get: () => undefined,
  } as unknown as Context
  const provider = registeredProvider(ctx)

  assert.equal(provider.id, FIRECRAWL_FETCH_PROVIDER_ID)
  assert.equal(provider.title, 'Firecrawl Scrape')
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
