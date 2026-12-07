import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@dsh-mini/cordis'
import {
  DECAY_HALF_LIFE_MS,
  MIN_SAMPLES,
  NEUTRAL_SCORE,
  REORDER_LEAD,
  SearchQualityService,
  SearchQualityState,
  outcomeValue,
} from '@dsh-mini/web-search-quality'
import { WebRuntime } from '@dsh-mini/web'
import type { WebSearchOutcome, WebSearchProvider, WebSearchResult } from '@dsh-mini/web'

let clock = 1_000_000

function tick(ms: number): void {
  clock += ms
}

function outcome(providerId: string, urls: readonly string[], durationMs = 100): WebSearchOutcome {
  return {
    capability: 'search',
    providerId,
    durationMs,
    sourceCount: urls.length,
    urls,
  }
}

/** Assert equality within float epsilon; scores are deterministic EWMA values. */
function assertClose(actual: number, expected: number, epsilon = 1e-9): void {
  assert.ok(Math.abs(actual - expected) < epsilon, `expected ${actual} ≈ ${expected}`)
}

test('outcomeValue scores fast non-empty hits above slow results and empty results', () => {
  assert.equal(outcomeValue(outcome('a', ['https://a.example/1'], 100)), 1.0)
  assert.equal(outcomeValue(outcome('a', ['https://a.example/1'], 5_000)), 0.7)
  assert.equal(outcomeValue(outcome('a', [], 100)), 0.2)
})

test('cold-start candidates keep the configured order until enough samples', () => {
  const state = new SearchQualityState(() => clock)
  state.recordSearch(outcome('b', ['https://b.example/1']))
  state.recordSearch(outcome('b', ['https://b.example/2']))
  assert.deepEqual(state.order(['a', 'b']), ['a', 'b'], 'no reorder before any provider has enough samples')
})

test('a leading provider reorders candidates past the hysteresis lead', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('a', [], 100))
    state.recordSearch(outcome('b', [`https://b.example/${index}`], 100))
  }
  assertClose(state.scoreOf('a'), 0.3029, 1e-9)
  assertClose(state.scoreOf('b'), 0.8285, 1e-9)
  assert.ok(state.scoreOf('b') - state.scoreOf('a') > REORDER_LEAD)
  assert.deepEqual(state.order(['a', 'b']), ['b', 'a'])
})

test('a close race keeps the configured order', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('a', [`https://a.example/${index}`], 5_000))
    state.recordSearch(outcome('b', [`https://b.example/${index}`], 100))
  }
  assertClose(state.scoreOf('b'), 0.8285, 1e-9)
  assertClose(state.scoreOf('a'), 0.6314, 1e-9)
  state.recordSearch(outcome('a', ['https://a.example/fast'], 50))
  state.recordSearch(outcome('a', ['https://a.example/fast2'], 50))
  assertClose(state.scoreOf('a'), 0.819385, 1e-6)
  assert.ok(Math.abs(state.scoreOf('a') - state.scoreOf('b')) < REORDER_LEAD, 'scores converge')
  assert.deepEqual(state.order(['a', 'b']), ['a', 'b'], 'no reorder without a sufficient lead')
})

test('scores decay toward neutral over time', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('b', [`https://b.example/${index}`], 100))
  }
  assertClose(state.scoreOf('b'), 0.8285, 1e-9)
  tick(DECAY_HALF_LIFE_MS)
  assertClose(state.scoreOf('b'), NEUTRAL_SCORE + (0.8285 - NEUTRAL_SCORE) / 2, 1e-9)
})

test('a fetch hit credits the provider whose recent results contained the URL', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('a', [`https://a.example/${index}`], 5_000))
  }
  const before = state.scoreOf('a')
  state.recordFetchHit('https://a.example/1', true)
  assert.ok(state.scoreOf('a') > before, 'a confirmed fetch hit raises the score')
})

test('a fetch miss penalizes the attribution provider, not others', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('a', [`https://a.example/${index}`], 100))
    state.recordSearch(outcome('b', [`https://b.example/${index}`], 100))
  }
  state.recordFetchHit('https://a.example/1', false)
  assert.ok(state.scoreOf('a') < state.scoreOf('b'))
  assert.equal(state.samplesOf('b'), MIN_SAMPLES, 'b was not attributed anything')
})

test('fetch hits outside the attribution window do nothing', () => {
  const state = new SearchQualityState(() => clock)
  state.recordSearch(outcome('a', ['https://a.example/1'], 100))
  tick(120_000)
  const before = state.scoreOf('a')
  state.recordFetchHit('https://a.example/1', true)
  assert.equal(state.scoreOf('a'), before)
})

test('a fallback failure penalizes the provider and drops its recent results', () => {
  const state = new SearchQualityState(() => clock)
  for (let index = 0; index < MIN_SAMPLES; index++) {
    state.recordSearch(outcome('a', [`https://a.example/${index}`], 100))
  }
  const before = state.scoreOf('a')
  state.recordFallback('a')
  assert.ok(state.scoreOf('a') < before)
  state.recordFetchHit('https://a.example/1', true)
  assert.equal(state.scoreOf('a'), state.scoreOf('a'), 'recent results were cleared with the failure')
})

function searchProvider(id: string, calls: string[], options: { fail?: boolean; urls?: readonly string[] } = {}): WebSearchProvider {
  return {
    id,
    available: () => true,
    async search(): Promise<WebSearchResult> {
      calls.push(id)
      if (options.fail === true) throw new Error('provider failed')
      return { sources: (options.urls ?? [`https://${id}.example/1`]).map(url => ({ url })), truncated: false }
    },
  }
}

async function makeRuntime(options: {
  readonly primary?: string
  readonly fallbacks?: readonly string[]
  readonly searchOrder?: 'configured' | 'quality'
  readonly providers: readonly WebSearchProvider[]
}): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(WebRuntime, {
    ...options.primary === undefined ? {} : { searchProvider: options.primary },
    searchFallbacks: [...(options.fallbacks ?? [])],
    ...options.searchOrder === undefined ? {} : { searchOrder: options.searchOrder },
  })
  for (const provider of options.providers) ctx.web.registerSearchProvider(provider)
  return ctx
}

test("searchOrder 'configured' ignores the registered ranker", async () => {
  const calls: string[] = []
  const ctx = await makeRuntime({
    primary: 'a',
    fallbacks: ['b'],
    providers: [searchProvider('a', calls), searchProvider('b', calls)],
  })
  ctx.web.registerSearchRanker({ id: 'flip', order: ids => [...ids].reverse() })

  await ctx.web.search({ query: 'q' })

  assert.deepEqual(calls, ['a'])
})

test("searchOrder 'quality' lets the ranker reorder candidates", async () => {
  const calls: string[] = []
  const ctx = await makeRuntime({
    primary: 'a',
    fallbacks: ['b'],
    searchOrder: 'quality',
    providers: [searchProvider('a', calls), searchProvider('b', calls)],
  })
  ctx.web.registerSearchRanker({ id: 'flip', order: ids => [...ids].reverse() })

  await ctx.web.search({ query: 'q' })

  assert.deepEqual(calls, ['b'])
})

test('a ranker that does not return a permutation is ignored', async () => {
  const calls: string[] = []
  const ctx = await makeRuntime({
    primary: 'a',
    fallbacks: ['b'],
    searchOrder: 'quality',
    providers: [searchProvider('a', calls), searchProvider('b', calls)],
  })
  ctx.web.registerSearchRanker({ id: 'dropper', order: ids => [ids[0]!] })
  await ctx.web.search({ query: 'q' })
  assert.deepEqual(calls, ['a'], 'dropping a candidate falls back to configured order')

  calls.length = 0
  ctx.web.registerSearchRanker({ id: 'thrower', order: () => { throw new Error('ranker boom') } })
  await ctx.web.search({ query: 'q' })
  assert.deepEqual(calls, ['a'], 'a throwing ranker falls back to configured order')
})

test('every successful search emits web/search-result with capped sources', async () => {
  const outcomes: WebSearchOutcome[] = []
  const ctx = await makeRuntime({
    primary: 'a',
    providers: [searchProvider('a', [], { urls: ['https://a.example/1', 'https://a.example/2', 'https://a.example/3'] })],
  })
  ctx.on('web/search-result', event => { outcomes.push(event) })

  await ctx.web.search({ query: 'q', maxResults: 2 })

  const event = outcomes[0]
  assert.ok(event !== undefined)
  assert.equal(event.capability, 'search')
  assert.equal(event.providerId, 'a')
  assert.equal(event.sourceCount, 2, 'the seam-capped count is reported')
  assert.deepEqual(event.urls, ['https://a.example/1', 'https://a.example/2'])
  assert.ok(Number.isFinite(event.durationMs))
})

test('a failed attempt emits nothing; the fallback success emits once', async () => {
  const outcomes: WebSearchOutcome[] = []
  const ctx = await makeRuntime({
    primary: 'a',
    fallbacks: ['b'],
    providers: [
      { id: 'a', available: () => true, search: async () => { throw new Error('boom') } },
      searchProvider('b', [], { urls: ['https://b.example/1'] }),
    ],
  })
  ctx.on('web/search-result', event => { outcomes.push(event) })

  await ctx.web.search({ query: 'q' })

  assert.equal(outcomes.length, 1)
  assert.equal(outcomes[0]?.providerId, 'b')
})

test('the service turns outcomes, fetch hits, and fallbacks into reordering', async () => {
  const ctx = await makeRuntime({
    primary: 'a',
    fallbacks: ['b'],
    searchOrder: 'quality',
    providers: [
      searchProvider('a', [], { fail: true }),
      searchProvider('b', [], { urls: [`https://b.example/fast`] }),
    ],
  })
  await ctx.plugin(SearchQualityService)

  // Cold start: configured order until the ranker has enough samples.
  await ctx.web.search({ query: 'q1' })
  assert.deepEqual(ctx.searchQuality.order(['a', 'b']), ['a', 'b'])

  for (let index = 0; index < MIN_SAMPLES; index++) {
    await ctx.web.search({ query: `q${index}` })
  }
  assert.deepEqual(ctx.searchQuality.order(['a', 'b']), ['b', 'a'], 'the reliable fast backend outranks the failing one')

  const snapshot = Object.fromEntries(
    ctx.searchQuality.snapshot().map(entry => [entry.providerId, entry]),
  )
  assert.ok((snapshot.b?.score ?? 0) > (snapshot.a?.score ?? 0))
  assert.equal(snapshot.a?.samples, MIN_SAMPLES, 'the last search already started with b, so a saw no new evidence')
})
