import assert from 'node:assert/strict'
import test from 'node:test'
import type { Context } from '@dsh-mini/cordis'
import { WebError } from '@dsh-mini/web'
import type { WebFetchProvider } from '@dsh-mini/web'
import { apply } from '../packages/web/web-fetch-jina/src/index.ts'
import type { Config } from '../packages/web/web-fetch-jina/src/index.ts'
import {
  JinaFetchProvider,
  JINA_FETCH_DEFAULT_BASE_URL,
  JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  JINA_FETCH_PROVIDER_ID,
} from '../packages/web/web-fetch-jina/src/provider.ts'
import type { JinaFetchProviderOptions } from '../packages/web/web-fetch-jina/src/provider.ts'

interface CapturedRequest {
  endpoint: string
  init: RequestInit
}

function makeProvider(
  overrides: Partial<JinaFetchProviderOptions> = {},
): JinaFetchProvider {
  return new JinaFetchProvider(() => ({
    baseURL: JINA_FETCH_DEFAULT_BASE_URL,
    timeoutMs: 1_000,
    maxContentChars: JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS,
    ...overrides,
  }))
}

function textResponse(
  body: string,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  })
}

function registeredProvider(ctx: Context): WebFetchProvider {
  const registered: WebFetchProvider[] = []
  const config = {
    apiKey: { get: () => undefined },
    apiKeyEnv: { get: () => 'JINA_API_KEY' },
    baseURL: { get: () => JINA_FETCH_DEFAULT_BASE_URL },
    timeoutMs: { get: () => 30_000 },
    maxContentChars: { get: () => JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS },
  } as unknown as Config
  ;(ctx as unknown as { web: { registerFetchProvider(provider: WebFetchProvider): () => void } })
    .web = { registerFetchProvider: (provider) => { registered.push(provider); return () => {} } }
  apply(ctx, config)
  const provider = registered[0]
  assert.ok(provider !== undefined)
  return provider
}

test('maps a reader response to a text body and targets the reader endpoint', async () => {
  const calls: CapturedRequest[] = []
  const provider = makeProvider({
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return textResponse('# Heading\n\nCleaned markdown body.')
    },
  })

  const result = await provider.fetch({ url: 'https://example.com/article' })

  assert.deepEqual(result, {
    url: 'https://example.com/article',
    statusCode: 200,
    body: { kind: 'text', content: '# Heading\n\nCleaned markdown body.' },
    truncated: false,
  })
  assert.equal(calls.length, 1)
  const call = calls[0]!
  assert.equal(call.endpoint, `${JINA_FETCH_DEFAULT_BASE_URL}/https://example.com/article`)
  assert.equal(call.init.method, 'GET')
  const headers = new Headers(call.init.headers)
  assert.equal(headers.get('accept'), 'text/plain')
  assert.equal(headers.get('x-return-format'), 'markdown')
  assert.equal(headers.get('authorization'), null, 'no key configured, no Authorization header')
})

test('sends the Authorization header only when a key resolves', async () => {
  const calls: CapturedRequest[] = []
  const keyed = makeProvider({
    apiKey: 'jina-test',
    fetch: async (endpoint, init) => {
      calls.push({ endpoint, init })
      return textResponse('body')
    },
  })
  await keyed.fetch({ url: 'https://example.com/a' })
  assert.equal(new Headers(calls[0]!.init.headers).get('authorization'), 'Bearer jina-test')

  let keylessCalls = 0
  const keyless = makeProvider({
    resolveApiKey: async () => undefined,
    fetch: async (_endpoint, init) => {
      keylessCalls++
      return textResponse('body', 200, { 'x-init': JSON.stringify([init.headers]) })
    },
  })
  await keyless.fetch({ url: 'https://example.com/b' })
  assert.equal(keylessCalls, 1)
})

test('caps content and marks the result truncated', async () => {
  const provider = makeProvider({
    maxContentChars: 5,
    fetch: async () => textResponse('0123456789'),
  })

  const result = await provider.fetch({ url: 'https://example.com/a' })

  assert.deepEqual(result.body, { kind: 'text', content: '01234' })
  assert.equal(result.truncated, true)
})

test('every dispatched failure is fallbackable and makes exactly one attempt', async () => {
  let calls = 0
  const provider = makeProvider({
    fetch: async () => {
      calls++
      return textResponse('rate limited', 429)
    },
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /HTTP 429/u)
    assert.match(error.message, /rate limit/u)
    assert.equal(error.fallbackable, true)
    return true
  })
  assert.equal(calls, 1, 'no retry loop: the chain, not this provider, moves on')
})

test('reports an empty 200 body as a provider error', async () => {
  const provider = makeProvider({
    fetch: async () => textResponse('   \n  '),
  })

  await assert.rejects(provider.fetch({ url: 'https://example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.match(error.message, /no content/u)
    return true
  })
})

test('rejects invalid, oversized, and credentialed URLs before dispatch', async () => {
  let calls = 0
  const provider = makeProvider({
    fetch: async () => {
      calls++
      return textResponse('body')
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
  await assert.rejects(provider.fetch({ url: 'https://user:pass@example.com/a' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_BLOCKED_URL')
    return true
  })
  assert.equal(calls, 0)
})

test('apply registers a provider that stays ready without any key', async () => {
  const ctx = {
    get: () => undefined,
  } as unknown as Context
  const provider = registeredProvider(ctx)

  assert.equal(provider.id, JINA_FETCH_PROVIDER_ID)
  assert.equal(provider.title, 'Jina Reader')
  assert.equal(provider.available(), true)
  assert.equal(await provider.ready?.(undefined), true, 'keyless mode is supported, not unconfigured')
})
