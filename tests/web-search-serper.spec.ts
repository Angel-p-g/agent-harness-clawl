import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { WebError } from '@dsh-mini/web'
import type { WebSearchProvider } from '@dsh-mini/web'
import {
  SerperSearchProvider,
  SERPER_SEARCH_DEFAULT_BASE_URL,
  SERPER_SEARCH_PROVIDER_ID,
} from '../packages/web/web-search-serper/src/provider.ts'
import type { SerperSearchProviderOptions } from '../packages/web/web-search-serper/src/provider.ts'
import { apply } from '../packages/web/web-search-serper/src/index.ts'
import type { Config } from '../packages/web/web-search-serper/src/index.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<SerperSearchProviderOptions> = {},
): SerperSearchProvider {
  return new SerperSearchProvider(() => ({
    baseURL: SERPER_SEARCH_DEFAULT_BASE_URL,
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

function organicResponse() {
  return {
    searchParameters: { q: 'Serper Search API', num: 3, engine: 'google' },
    organic: [
      {
        title: 'Serper Dashboard',
        link: 'https://serper.dev/dashboard',
        snippet: 'Serper is a Google Search API for agents.',
        position: 1,
        date: '1 hour ago',
      },
      {
        title: 'Serper Docs',
        link: 'https://serper.dev/dashboard',
        snippet: 'Duplicate URL is dropped.',
        position: 2,
      },
      {
        title: 'Unparseable date',
        link: 'https://example.com/unparsed',
        snippet: 'No parseable publication date.',
        date: 'sometime',
      },
    ],
    peopleAlsoAsk: [{ question: 'What is Serper?' }],
    credits: 1,
  }
}

test('maps a complete Serper response to normalized sources', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse(organicResponse())
    },
  })

  const result = await provider.search({ query: 'Serper Search API', maxResults: 5 })

  assert.deepEqual(result, {
    sources: [
      {
        url: 'https://serper.dev/dashboard',
        title: 'Serper Dashboard',
        summary: 'Serper is a Google Search API for agents.',
      },
      {
        url: 'https://example.com/unparsed',
        title: 'Unparseable date',
        summary: 'No parseable publication date.',
      },
    ],
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${SERPER_SEARCH_DEFAULT_BASE_URL}/search`)
  assert.deepEqual(requestBody(call), { q: 'Serper Search API', num: 5 })
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('x-api-key'), 'serper-test')
  assert.equal(headers.get('content-type'), 'application/json')
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.redirect, 'error')
})

test('uses the API default result count when the request does not bound it', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return jsonResponse({ organic: [] })
    },
  })

  await provider.search({ query: 'Serper Search API' })

  assert.deepEqual(requestBody(calls[0]!), { q: 'Serper Search API', num: 10 })
})

test('clamps the result bound to the API range', async () => {
  const bodies: Record<string, unknown>[] = []
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async (_endpoint, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return jsonResponse({ organic: [] })
    },
  })

  await provider.search({ query: 'a', maxResults: 0 })
  await provider.search({ query: 'b', maxResults: 500 })

  assert.equal(bodies[0]?.num, 1)
  assert.equal(bodies[1]?.num, 100)
})

test('exposes answerBox and knowledgeGraph text as content', async () => {
  const answerBoxProvider = makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({
      organic: [{ link: 'https://example.com/a' }],
      answerBox: { answer: null, snippet: '42 meters' },
    }),
  })
  const answerBoxResult = await answerBoxProvider.search({ query: 'height' })
  assert.equal(answerBoxResult.content, '42 meters')

  const knowledgeProvider = makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({
      organic: [{ link: 'https://example.com/b' }],
      knowledgeGraph: { description: 'A mountain range in South Asia.' },
    }),
  })
  const knowledgeResult = await knowledgeProvider.search({ query: 'Himalayas' })
  assert.equal(knowledgeResult.content, 'A mountain range in South Asia.')
})

test('an empty organic list is a successful empty result without content', async () => {
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({ organic: [] }),
  })
  const result = await provider.search({ query: 'nothing matches' })
  assert.deepEqual(result, { sources: [], truncated: false })
})

test('a response without an organic array is a provider error', async () => {
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({ organic: 'nope' }),
  })
  await assert.rejects(
    provider.search({ query: 'x' }),
    (error: unknown) => error instanceof WebError
      && error.code === 'WEB_PROVIDER_ERROR'
      && /organic/u.test(error.message),
  )
})

test('a missing credential names SERPER_API_KEY and is not fallbackable', async () => {
  const provider = makeProvider({
    fetch: async () => jsonResponse({ organic: [] }),
  })
  await assert.rejects(
    provider.search({ query: 'x' }),
    (error: unknown) => error instanceof WebError
      && error.code === 'WEB_PROVIDER_CREDENTIAL_MISSING'
      && /SERPER_API_KEY/u.test(error.message),
  )
})

test('HTTP 400 is not fallbackable; 401 and 429 are', async () => {
  const providerFor = (status: number): SerperSearchProvider => makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({ message: 'nope' }, status),
  })

  const invalid = await providerFor(400).search({ query: 'x' }).catch(error => error as WebError) as WebError
  assert.equal(invalid.fallbackable, false)

  for (const status of [401, 429, 500]) {
    const error = await providerFor(status).search({ query: 'x' }).catch(candidate => candidate as WebError) as WebError
    assert.equal(error.fallbackable, true, `HTTP ${status} permits fallback`)
  }
})

test('the 401 message points at SERPER_API_KEY', async () => {
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async () => jsonResponse({ message: 'Unauthorized' }, 401),
  })
  await assert.rejects(
    provider.search({ query: 'x' }),
    (error: unknown) => error instanceof WebError && /SERPER_API_KEY/u.test(error.message),
  )
})

test('retries 429 within the deadline and then succeeds', async () => {
  let attempts = 0
  const sleeps: number[] = []
  const provider = makeProvider({
    apiKey: 'serper-test',
    maxRetries: 2,
    sleep: async ms => { sleeps.push(ms) },
    fetch: async () => {
      attempts += 1
      return attempts === 1 ? jsonResponse({ message: 'slow down' }, 429) : jsonResponse(organicResponse())
    },
  })

  const result = await provider.search({ query: 'Serper Search API' })
  assert.equal(attempts, 2)
  assert.equal(result.sources.length, 2)
  assert.equal(sleeps.length, 1)
})

test('does not retry HTTP 400', async () => {
  let attempts = 0
  const provider = makeProvider({
    apiKey: 'serper-test',
    maxRetries: 2,
    sleep: async () => {},
    fetch: async () => {
      attempts += 1
      return jsonResponse({ message: 'bad request' }, 400)
    },
  })

  await assert.rejects(provider.search({ query: 'x' }), /HTTP 400/u)
  assert.equal(attempts, 1)
})

test('honors a caller abort as WEB_ABORTED', async () => {
  const controller = new AbortController()
  const provider = makeProvider({
    apiKey: 'serper-test',
    fetch: async (_endpoint, init) => {
      controller.abort()
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init.signal!
        if (signal.aborted) reject(signal.reason)
        else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    },
  })

  await assert.rejects(
    provider.search({ query: 'x', }, controller.signal),
    (error: unknown) => error instanceof WebError && error.code === 'WEB_ABORTED',
  )
})

test('surfaces an exhausted deadline as a timeout error', async () => {
  const provider = makeProvider({
    apiKey: 'serper-test',
    timeoutMs: 20,
    fetch: async (_endpoint, init) => await new Promise<Response>((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal!.reason))
    }),
  })

  await assert.rejects(
    provider.search({ query: 'x' }),
    (error: unknown) => error instanceof WebError
      && error.code === 'WEB_PROVIDER_ERROR'
      && /timed out/u.test(error.message),
  )
})

test('available() tracks the credential and settings sanity', () => {
  const configured = makeProvider({ apiKey: 'serper-test' })
  const unconfigured = makeProvider()
  const badTimeout = makeProvider({ apiKey: 'serper-test', timeoutMs: 0 })
  assert.equal(configured.available(), true)
  assert.equal(unconfigured.available(), false)
  assert.equal(badTimeout.available(), false)
})

test('registers a ready-checked provider through the plugin apply', async () => {
  const registered: WebSearchProvider[] = []
  const ctx = {
    web: { registerSearchProvider: (provider: WebSearchProvider) => { registered.push(provider); return () => {} } },
  } as unknown as Context
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'SERPER_API_KEY' },
    baseURL: { get: () => SERPER_SEARCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxRetries: { get: () => 2 },
  } as unknown as Config
  apply(ctx, config)

  const provider = registered[0]
  assert.ok(provider !== undefined)
  assert.equal(provider.id, SERPER_SEARCH_PROVIDER_ID)
  assert.equal(provider.available(), true)
  assert.equal(await provider.ready?.('deepseek'), false, 'an absent key is not ready')
})
