import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import { WebError, WebRuntime } from '@dsh-mini/web'
import type {
  WebFetchProvider,
  WebFetchResult,
  WebProviderFallback,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from '@dsh-mini/web'

interface ProviderOptions {
  readonly available?: boolean
  readonly ready?: boolean
  readonly fail?: unknown
}

function result(query: string): WebSearchResult {
  return {
    sources: [{ url: `https://results.example/${encodeURIComponent(query)}` }],
    truncated: false,
  }
}

function makeProvider(
  id: string,
  calls: string[],
  options: ProviderOptions = {},
): WebSearchProvider {
  return {
    id,
    available: () => options.available ?? true,
    async ready() {
      return options.ready ?? true
    },
    async search(request: WebSearchRequest): Promise<WebSearchResult> {
      calls.push(id)
      if (options.fail !== undefined) throw options.fail
      return result(request.query)
    },
  }
}

async function makeRuntime(
  options: {
    readonly primary?: string
    readonly fallbacks?: readonly string[]
    readonly providers: readonly WebSearchProvider[]
  },
  onFallback?: (fallback: WebProviderFallback) => void,
): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {
    ...options.primary === undefined ? {} : { searchProvider: options.primary },
    searchFallbacks: [...(options.fallbacks ?? [])],
  })
  for (const provider of options.providers) ctx.web.registerSearchProvider(provider)
  if (onFallback !== undefined) {
    ctx.on('web/provider-fallback', fallback => { onFallback(fallback) })
  }
  return ctx
}

test('falls back after a retryable primary failure and reports the transition', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const primaryFailure = new WebError('primary timed out', 'WEB_PROVIDER_ERROR')
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { fail: primaryFailure }),
      makeProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['primary', 'secondary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0]?.capability, 'search')
  assert.equal(transitions[0]?.from, 'primary')
  assert.equal(transitions[0]?.to, 'secondary')
  assert.equal(transitions[0]?.error, primaryFailure)
})

test('falls back when the configured primary is not usable', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { available: false }),
      makeProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['secondary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0]?.from, 'primary')
  assert.equal(transitions[0]?.to, 'secondary')
  assert.equal(transitions[0]?.error.code, 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
})

test('falls back when the configured primary is not registered', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const ctx = await makeRuntime({
    primary: 'missing',
    fallbacks: ['secondary'],
    providers: [makeProvider('secondary', calls)],
  }, fallback => { transitions.push(fallback) })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['secondary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0]?.from, 'missing')
  assert.equal(transitions[0]?.to, 'secondary')
  assert.equal(transitions[0]?.error.code, 'WEB_PROVIDER_CONFIGURED_MISSING')
})

test('does not report a fallback when the primary succeeds despite an invalid entry', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['missing'],
    providers: [makeProvider('primary', calls)],
  }, fallback => { transitions.push(fallback) })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['primary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
  assert.deepEqual(transitions, [])
})

test('does not fall back for a non-fallbackable request error', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const requestError = new WebError('query is invalid', 'WEB_PROVIDER_ERROR', { fallbackable: false })
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { fail: requestError }),
      makeProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  await assert.rejects(ctx.web.search({ query: '' }), (error: unknown) => {
    assert.equal(error, requestError)
    return true
  })

  assert.deepEqual(calls, ['primary'])
  assert.deepEqual(transitions, [])
})

test('does not fall back when the caller cancels during a search', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const controller = new AbortController()
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      {
        id: 'primary',
        available: () => true,
        async search() {
          calls.push('primary')
          controller.abort()
          throw new WebError('search aborted', 'WEB_ABORTED', { cause: controller.signal.reason })
        },
      },
      makeProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  await assert.rejects(ctx.web.search({ query: 'news' }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.deepEqual(calls, ['primary'])
  assert.deepEqual(transitions, [])
})

test('an already-cancelled signal never calls a provider', async () => {
  const calls: string[] = []
  const controller = new AbortController()
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls),
      makeProvider('secondary', calls),
    ],
  })

  controller.abort()
  await assert.rejects(ctx.web.search({ query: 'news' }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.deepEqual(calls, [])
})

test('tries fallbacks in declaration order and deduplicates them', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const ctx = await makeRuntime({
    primary: 'first',
    fallbacks: ['first', 'third', 'second', 'third'],
    providers: [
      makeProvider('first', calls, { fail: new WebError('first failed', 'WEB_PROVIDER_ERROR') }),
      makeProvider('second', calls, { fail: new WebError('second failed', 'WEB_PROVIDER_ERROR') }),
      makeProvider('third', calls, { fail: new WebError('third failed', 'WEB_PROVIDER_ERROR') }),
    ],
  }, fallback => { transitions.push(fallback) })

  await assert.rejects(ctx.web.search({ query: 'news' }), /all search providers failed/)

  assert.deepEqual(calls, ['first', 'third', 'second'])
  assert.deepEqual(transitions.map(item => [item.from, item.to]), [
    ['first', 'third'],
    ['third', 'second'],
  ])
})

test('aggregates every failure when all candidates fail', async () => {
  const calls: string[] = []
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary', 'missing'],
    providers: [
      makeProvider('primary', calls, { fail: new WebError('primary unavailable', 'WEB_PROVIDER_ERROR') }),
      makeProvider('secondary', calls, { fail: new WebError('secondary timed out', 'WEB_PROVIDER_ERROR') }),
    ],
  })

  await assert.rejects(ctx.web.search({ query: 'news' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.equal(error.fallbackable, false)
    assert.match(error.message, /primary \(WEB_PROVIDER_ERROR\): primary unavailable/)
    assert.match(error.message, /secondary \(WEB_PROVIDER_ERROR\): secondary timed out/)
    assert.match(error.message, /missing \(WEB_PROVIDER_CONFIGURED_MISSING\)/)
    assert.ok(error.cause instanceof AggregateError)
    assert.equal(error.cause.errors.length, 3)
    return true
  })
  assert.deepEqual(calls, ['primary', 'secondary'])
})

test('wraps a non-WebError provider failure and falls back', async () => {
  const calls: string[] = []
  const ctx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { fail: new TypeError('socket closed') }),
      makeProvider('secondary', calls),
    ],
  })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['primary', 'secondary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
})

test('readiness is true when any candidate is ready and false when none is', async () => {
  const calls: string[] = []
  const readyCtx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { ready: false }),
      makeProvider('secondary', calls, { ready: true }),
    ],
  })
  assert.equal(await readyCtx.web.searchReady(), true)

  const notReadyCtx = await makeRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeProvider('primary', calls, { ready: false }),
      makeProvider('secondary', calls, { ready: false }),
    ],
  })
  assert.equal(await notReadyCtx.web.searchReady(), false)
})

test('readiness stays true when selection fails so execution can report the error', async () => {
  const ctx = await makeRuntime({ primary: 'missing', providers: [] })

  assert.equal(await ctx.web.searchReady(), true)
  await assert.rejects(ctx.web.search({ query: 'news' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_CONFIGURED_MISSING')
    return true
  })
})

test('a failing fallback observer cannot block failover', async () => {
  const calls: string[] = []
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {
    searchProvider: 'primary',
    searchFallbacks: ['secondary'],
  })
  ctx.web.registerSearchProvider(makeProvider('primary', calls, {
    fail: new WebError('primary failed', 'WEB_PROVIDER_ERROR'),
  }))
  ctx.web.registerSearchProvider(makeProvider('secondary', calls))
  ctx.on('web/provider-fallback', () => { throw new Error('observer failed') })

  const search = await ctx.web.search({ query: 'news' })

  assert.deepEqual(calls, ['primary', 'secondary'])
  assert.equal(search.sources[0]?.url, 'https://results.example/news')
})

function makeFetchProvider(
  id: string,
  calls: string[],
  options: ProviderOptions = {},
): WebFetchProvider {
  return {
    id,
    available: () => options.available ?? true,
    async ready() {
      return options.ready ?? true
    },
    async fetch(): Promise<WebFetchResult> {
      calls.push(id)
      if (options.fail !== undefined) throw options.fail
      return {
        url: 'https://page.example/article',
        statusCode: 200,
        body: { kind: 'text', content: 'page body' },
        truncated: false,
      }
    },
  }
}

async function makeFetchRuntime(
  options: {
    readonly primary?: string
    readonly fallbacks?: readonly string[]
    readonly providers: readonly WebFetchProvider[]
  },
  onFallback?: (fallback: WebProviderFallback) => void,
): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {
    ...options.primary === undefined ? {} : { fetchProvider: options.primary },
    fetchFallbacks: [...(options.fallbacks ?? [])],
  })
  for (const provider of options.providers) ctx.web.registerFetchProvider(provider)
  if (onFallback !== undefined) {
    ctx.on('web/provider-fallback', fallback => { onFallback(fallback) })
  }
  return ctx
}

test('fetch falls back after a fallbackable primary failure and reports the transition', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const primaryFailure = new WebError('tavily quota exhausted', 'WEB_PROVIDER_ERROR')
  const ctx = await makeFetchRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeFetchProvider('primary', calls, { fail: primaryFailure }),
      makeFetchProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  const fetch = await ctx.web.fetch({ url: 'https://page.example/article' })

  assert.deepEqual(calls, ['primary', 'secondary'])
  assert.equal(fetch.statusCode, 200)
  assert.equal(transitions.length, 1)
  assert.equal(transitions[0]?.capability, 'fetch')
  assert.equal(transitions[0]?.from, 'primary')
  assert.equal(transitions[0]?.to, 'secondary')
  assert.equal(transitions[0]?.error, primaryFailure)
})

test('fetch falls back when the configured primary is unusable or missing', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const ctx = await makeFetchRuntime({
    primary: 'unavailable',
    fallbacks: ['missing', 'secondary'],
    providers: [
      makeFetchProvider('unavailable', calls, { available: false }),
      makeFetchProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  const fetch = await ctx.web.fetch({ url: 'https://page.example/article' })

  assert.deepEqual(calls, ['secondary'])
  assert.equal(fetch.body.content, 'page body')
  assert.deepEqual(transitions.map(item => [item.from, item.to, item.error.code]), [
    ['unavailable', 'secondary', 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE'],
  ])
})

test('fetch reports outright failure when every candidate fails', async () => {
  const calls: string[] = []
  const ctx = await makeFetchRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeFetchProvider('primary', calls, { fail: new WebError('tavily failed', 'WEB_PROVIDER_ERROR') }),
      makeFetchProvider('secondary', calls, { fail: new WebError('connection refused', 'WEB_PROVIDER_ERROR') }),
    ],
  })

  await assert.rejects(ctx.web.fetch({ url: 'https://page.example/article' }), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_PROVIDER_ERROR')
    assert.equal(error.fallbackable, false)
    assert.match(error.message, /all fetch providers failed/u)
    assert.match(error.message, /primary \(WEB_PROVIDER_ERROR\): tavily failed/u)
    assert.match(error.message, /secondary \(WEB_PROVIDER_ERROR\): connection refused/u)
    assert.ok(error.cause instanceof AggregateError)
    assert.equal(error.cause.errors.length, 2)
    return true
  })
  assert.deepEqual(calls, ['primary', 'secondary'])
})

test('fetch keeps caller cancellation from switching providers', async () => {
  const calls: string[] = []
  const transitions: WebProviderFallback[] = []
  const controller = new AbortController()
  const ctx = await makeFetchRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      {
        id: 'primary',
        available: () => true,
        async fetch() {
          calls.push('primary')
          controller.abort()
          throw new WebError('fetch aborted', 'WEB_ABORTED', { cause: controller.signal.reason })
        },
      },
      makeFetchProvider('secondary', calls),
    ],
  }, fallback => { transitions.push(fallback) })

  await assert.rejects(ctx.web.fetch({ url: 'https://page.example/article' }, controller.signal), (error: unknown) => {
    assert.ok(error instanceof WebError)
    assert.equal(error.code, 'WEB_ABORTED')
    return true
  })
  assert.deepEqual(calls, ['primary'])
  assert.deepEqual(transitions, [])
})

test('fetch readiness is true when any candidate is ready and false when none is', async () => {
  const calls: string[] = []
  const readyCtx = await makeFetchRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeFetchProvider('primary', calls, { ready: false }),
      makeFetchProvider('secondary', calls, { ready: true }),
    ],
  })
  assert.equal(await readyCtx.web.fetchReady(), true)

  const notReadyCtx = await makeFetchRuntime({
    primary: 'primary',
    fallbacks: ['secondary'],
    providers: [
      makeFetchProvider('primary', calls, { ready: false }),
      makeFetchProvider('secondary', calls, { ready: false }),
    ],
  })
  assert.equal(await notReadyCtx.web.fetchReady(), false)
})
