/**
 * Service Definition for the web access capability seam (`ctx.web`): registries and provider-selecting execution for search and
 * fetch. Duplicate ids are rejected. At execution time, a configured provider must exist and
 * be usable; without one, exactly one usable provider is required, so selection never depends
 * on registration order.
 * @module @dsh-mini/web
 */

import { appendFileSync } from 'node:fs'
import { Context, Service, type Volatile } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import type {
  BrowserProvider,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderInfo,
  WebProviderList,
  WebSearchOutcome,
  WebSearchProvider,
  WebSearchRanker,
  WebSearchRequest,
  WebSearchResult,
} from './types.ts'
import { WebError } from './types.ts'

/**
 * Append one JSON line to DSH_DIAG_FILE when set, else no-op. The bench workdir
 * survives a runner-side kill, so per-attempt web records show which provider
 * and target URL were in flight when the runner aborted the task.
 */
function diagWeb(event: Record<string, unknown>): void {
  const file = process.env.DSH_DIAG_FILE
  if (file === undefined || file.length === 0) return
  try {
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`)
  } catch {
    // Diagnostics must never break the request path.
  }
}

export {
  WebError,
  browserProtectedFieldReason,
} from './types.ts'
export type {
  BrowserActionKind,
  BrowserFieldAttributes,
  BrowserLoginResult,
  BrowserProvider,
  BrowserSession,
  BrowserSnapshot,
  BrowserSnapshotElement,
  WebBrowserActionRecord,
  WebBrowserDecision,
  WebBrowserIntent,
  WebErrorOptions,
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderFallback,
  WebProviderInfo,
  WebProviderList,
  WebSearchOutcome,
  WebSearchProvider,
  WebSearchRanker,
  WebSearchRequest,
  WebSearchResult,
  WebSearchSource,
} from './types.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    web: WebRuntime
  }
}

/** Selection inputs for execution-time provider resolution. */
interface Selection<P> {
  /** The configured provider id for this capability, if any. */
  readonly configuredId?: string
  /** Providers registered for this capability kind. */
  readonly providers: ReadonlyMap<string, P>
}

/**
 * Config for the web seam. `searchProvider` / `fetchProvider` pin which provider
 * wins for each capability; both are optional (a single registered usable
 * provider auto-selects). `searchFallbacks` / `fetchFallbacks` are explicit
 * ordered lists tried after the capability's primary provider fails in a
 * fallback-eligible way.
 * Each operation reads the current value, so a settings change applies to the
 * next search or fetch without remounting the service. Operational overrides
 * such as environment variables must feed these same fields rather than
 * introduce a hidden priority chain.
 */
export interface WebRuntimeConfig {
  /** Explicit search provider id. Omitted = auto-select when exactly one usable. */
  readonly searchProvider: Volatile<string | undefined>
  /**
   * Ordered search provider ids to try after the primary. Deduplicated;
   * entries equal to the primary are ignored. Empty = no failover.
   */
  readonly searchFallbacks: Volatile<readonly string[]>
  /** Explicit fetch provider id. Omitted = auto-select when exactly one usable. */
  readonly fetchProvider: Volatile<string | undefined>
  /**
   * Ordered fetch provider ids to try after the primary. Deduplicated;
   * entries equal to the primary are ignored. Empty = no failover.
   */
  readonly fetchFallbacks: Volatile<readonly string[]>
  /**
   * Search candidate ordering. `'configured'` (default) keeps the configured
   * primary and fallback order; `'quality'` lets the registered
   * {@link WebSearchRanker} reorder the candidates. The ranker only reorders;
   * it never adds, removes, or calls providers.
   */
  readonly searchOrder: Volatile<'configured' | 'quality'>
  /**
   * Explicit browser provider id. Omitted = auto-select when exactly one usable.
   * Sessions carry login state, so there is deliberately no browser fallback
   * list: the provider is chosen once per session and never silently switched.
   */
  readonly browserProvider: Volatile<string | undefined>
}

/**
 * The web access service. Registered as `ctx.web` (one instance per context)
 * and exposed to Clients as the `web` Remote namespace (`listProviders`).
 *
 * Selection semantics (resolved at execution time, never order-dependent):
 * - A configured id that is registered and `available()` → that provider.
 * - A configured id not registered → `WEB_PROVIDER_CONFIGURED_MISSING`.
 * - A configured id registered but unavailable →
 *   `WEB_PROVIDER_CONFIGURED_UNAVAILABLE`.
 * - No id configured, exactly one registered usable provider → that provider.
 * - No id configured, multiple usable providers → `WEB_PROVIDER_AMBIGUOUS`.
 * - No id configured, no usable provider → `WEB_PROVIDER_UNAVAILABLE`.
 *
 * Search and fetch additionally support an explicit ordered fallbacks list
 * (`searchFallbacks` / `fetchFallbacks`). The primary is tried first; when its
 * selection is unusable or its execution fails with a fallback-eligible
 * {@link WebError}, each fallback in order is tried until one succeeds. Invalid
 * query errors and caller cancellation never switch providers. No fallback is
 * implicit: an empty list preserves the single-provider semantics above.
 */
export class WebRuntime extends Service {
  /**
   * Provider selection config. Operational env overrides feed the SAME fields:
   * `$DSH_WEB_SEARCH_PROVIDER` / `$DSH_WEB_FETCH_PROVIDER` are equivalent to
   * `searchProvider` / `fetchProvider` and are NOT a hidden priority chain.
   */
  static Config = z.object({
    searchProvider: z.string().volatile(),
    searchFallbacks: z.array(z.string()).default([]).volatile(),
    fetchProvider: z.string().volatile(),
    fetchFallbacks: z.array(z.string()).default([]).volatile(),
    searchOrder: z.union(['configured', 'quality'] as const).default('configured').volatile(),
    browserProvider: z.string().volatile(),
  })

  private searchProviders = new Map<string, WebSearchProvider>()
  private fetchProviders = new Map<string, WebFetchProvider>()
  private browserProviders = new Map<string, BrowserProvider>()
  private searchRanker: WebSearchRanker | undefined
  private readonly searchProviderEnv: string | undefined
  private readonly fetchProviderEnv: string | undefined

  constructor(ctx: Context, private readonly config: WebRuntimeConfig) {
    super(ctx, 'web')
    this.searchProviderEnv = process.env.DSH_WEB_SEARCH_PROVIDER
    this.fetchProviderEnv = process.env.DSH_WEB_FETCH_PROVIDER
  }

  /**
   * Register a search provider. `listProviders()` lists it until the
   * registration is disposed, which happens with the calling fiber or through
   * the returned disposer; registration and disposal each emit
   * `web/providers-changed`. Throws {@link WebError} `WEB_DUPLICATE_PROVIDER`
   * if its id is already registered for search.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerSearchProvider(provider: WebSearchProvider): () => void {
    return this.registerProvider(this.searchProviders, provider)
  }

  /**
   * Register a fetch provider, with the listing, disposal, and event behavior
   * of {@link WebRuntime.registerSearchProvider}. Throws {@link WebError}
   * `WEB_DUPLICATE_PROVIDER` if its id is already registered for fetch.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerFetchProvider(provider: WebFetchProvider): () => void {
    return this.registerProvider(this.fetchProviders, provider)
  }

  /**
   * Register a browser provider, with the listing, disposal, and event behavior
   * of {@link WebRuntime.registerSearchProvider}. Throws {@link WebError}
   * `WEB_DUPLICATE_PROVIDER` if its id is already registered for browser.
   * @param provider - the provider; its `id` is the registry key.
   * @returns the disposer that unregisters the provider.
   */
  registerBrowserProvider(provider: BrowserProvider): () => void {
    return this.registerProvider(this.browserProviders, provider)
  }

  /**
   * Resolve the browser provider for one session — the same selection rules as
   * search and fetch, but without a fallback list: a session carries login
   * state, so switching providers mid-session would silently lose it. Throws
   * {@link WebError} with the usual selection codes when no provider is usable.
   */
  browser(): BrowserProvider {
    const configuredId = this.config.browserProvider.get()
    return resolveProvider({
      providers: this.browserProviders,
      ...configuredId !== undefined ? { configuredId } : {},
    })
  }

  /**
   * Whether a `web-browser` call would find a usable provider. False when no
   * browser provider is registered, none is usable, or several are usable with
   * no `browserProvider` configured — so the tool hides rather than failing at
   * execution time. Asks the resolved provider's `ready()` when implemented.
   */
  async browserReady(llmProvider?: string): Promise<boolean> {
    if (this.browserProviders.size === 0) return false
    let provider: BrowserProvider
    try {
      provider = this.browser()
    } catch (_selectionFailure) {
      return false
    }
    return await provider.ready?.(llmProvider) ?? true
  }

  /**
   * Register the adaptive search-ordering strategy consulted when
   * `searchOrder` is `'quality'`. Registration lasts until the calling fiber
   * disposes or the returned disposer runs; a later registration replaces the
   * earlier one.
   * @param ranker - the ordering strategy.
   * @returns the disposer that unregisters the ranker.
   */
  registerSearchRanker(ranker: WebSearchRanker): () => void {
    const self = this
    const dispose = this.ctx.effect(function* () {
      self.searchRanker = ranker
      yield () => {
        if (self.searchRanker === ranker) self.searchRanker = undefined
      }
    }, 'web.registerSearchRanker()')
    return () => void dispose()
  }

  private registerProvider<P extends { readonly id: string }>(store: Map<string, P>, provider: P): () => void {    if (store.has(provider.id)) {
      throw new WebError(`a web provider with id "${provider.id}" is already registered`, 'WEB_DUPLICATE_PROVIDER')
    }
    const emitChanged = (): void => { this.emitProvidersChanged() }
    const dispose = this.ctx.effect(function* () {
      store.set(provider.id, provider)
      emitChanged()
      yield () => {
        store.delete(provider.id)
        emitChanged()
      }
    }, 'web.registerProvider()')
    // ctx.effect's disposer returns Promise<void>; our disposer API is
    // synchronous fire-and-forget — discard the (always-resolved) promise.
    return () => void dispose()
  }

  /**
   * List every registered search and fetch provider for provider pickers.
   * Availability does not filter the lists.
   * @returns detached `{ id, title, description }` entries per capability, in registration order.
   */
  listProviders(): WebProviderList {
    return {
      search: [...this.searchProviders.values()].map(providerInfo),
      fetch: [...this.fetchProviders.values()].map(providerInfo),
      browser: [...this.browserProviders.values()].map(providerInfo),
    }
  }

  /** Emit `web/providers-changed`, containing each listener's failure so none vetoes the mutation. */
  private emitProvidersChanged(): void {
    for (const listener of this.ctx.events.dispatch('emit', ['web/providers-changed'])) {
      try {
        const returned: unknown = listener()
        void Promise.resolve(returned).catch((error: unknown) => { this.warnListenerFailure(error) })
      } catch (error: unknown) {
        this.warnListenerFailure(error)
      }
    }
  }

  private warnListenerFailure(error: unknown): void {
    this.ctx.logger.warn('web: a web/providers-changed listener failed')
    this.ctx.logger.warn(error)
  }

  /**
   * Run one search through the selected provider, then through configured
   * `searchFallbacks` in order when a failure permits switching. Resolves the
   * candidate list at call time with the selection rules above; throws
   * {@link WebError} when no candidate is usable or all fail. A non-fallbackable
   * failure stops immediately. When all candidates fail, the error aggregates
   * every failure; a single failure is rethrown unchanged. Each actual switch
   * emits `web/provider-fallback`. The seam enforces `request.maxResults` on the
   * result: if the provider over-returns, `sources[]` is truncated and
   * `truncated` set.
   * @param request - the query and optional result limit.
   * @param signal - optional cancellation signal forwarded to the provider.
   * @returns the first successful provider's results, capped to `request.maxResults`.
   */
  async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
    const plan = this.planProviders('search', this.config.searchProvider.get() ?? this.searchProviderEnv, this.config.searchFallbacks.get(), this.searchProviders)
    if (signal?.aborted === true) {
      throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
    }
    if (!plan.primarySelected) {
      this.emitProviderFallback(plan.configuredId, plan.providers[0]!.id, plan.failures[0]!.error, 'search')
    }

    const failures: ProviderFailure[] = [...plan.failures]
    for (let index = 0; index < plan.providers.length; index += 1) {
      if (signal?.aborted) {
        throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
      }
      const provider = plan.providers[index]!
      try {
        const startedAt = Date.now()
        diagWeb({ event: 'web-search-start', provider: provider.id, query: request.query })
        const result = await provider.search(request, signal)
        const capped = capSources(result, request.maxResults)
        diagWeb({ event: 'web-search-ok', provider: provider.id, ms: Date.now() - startedAt })
        this.emitSearchResult(provider.id, Date.now() - startedAt, capped)
        return capped
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
        }
        const failure = asWebError(error, provider.id, 'search')
        diagWeb({ event: 'web-search-error', provider: provider.id, code: failure.code })
        failures.push({ provider: provider.id, error: failure })
        const next = plan.providers[index + 1]
        if (next === undefined || !failure.fallbackable) throw aggregateProviderFailure(failures, 'search')
        this.emitProviderFallback(provider.id, next.id, failure, 'search')
      }
    }
    throw aggregateProviderFailure(failures, 'search')
  }

  /**
   * Whether at least one candidate `search()` would try can authenticate a
   * search made for a model request on the `llmProvider` chat route. Asks each
   * candidate's `ready()` in order until one answers true; a provider without
   * `ready()` counts as ready. Makes no network calls. A selection failure
   * answers true, because `search()` reports that failure as a structured
   * `WebError`.
   * @param llmProvider - the provider route id of the model request, when known.
   * @returns false only when every selected candidate reports that it cannot authenticate.
   */
  async searchReady(llmProvider?: string): Promise<boolean> {
    let plan: CandidatePlan<WebSearchProvider>
    try { plan = this.planProviders('search', this.config.searchProvider.get() ?? this.searchProviderEnv, this.config.searchFallbacks.get(), this.searchProviders) }
    catch (_selectionFailure) { return true /* The operation surfaces the same failure when called. */ }
    for (const provider of plan.providers) {
      if (await provider.ready?.(llmProvider) ?? true) return true
    }
    return false
  }

  /**
   * Resolve the ordered candidates for one capability. A primary selection
   * failure and invalid fallback entries are collected for the final aggregate
   * error so the user can see which configuration entries were skipped.
   */
  private planProviders<P extends ResolvableProvider>(
    kind: 'search' | 'fetch',
    configuredId: string | undefined,
    fallbacks: readonly string[],
    store: ReadonlyMap<string, P>,
  ): CandidatePlan<P> {
    const providers: P[] = []
    const failures: ProviderFailure[] = []
    let primary: P | undefined
    let primarySelected = false
    try {
      primary = resolveProvider({
        providers: store,
        ...configuredId !== undefined ? { configuredId } : {},
      })
      providers.push(primary)
      primarySelected = true
    } catch (error: unknown) {
      failures.push({
        ...configuredId === undefined ? {} : { provider: configuredId },
        error: asWebError(error, configuredId ?? kind, kind),
      })
    }

    for (const id of new Set(fallbacks)) {
      if (id === primary?.id) continue
      const provider = store.get(id)
      if (provider === undefined) {
        failures.push({
          provider: id,
          error: new WebError(
            `configured fallback web provider "${id}" is not registered`,
            'WEB_PROVIDER_CONFIGURED_MISSING',
          ),
        })
        continue
      }
      if (!provider.available()) {
        failures.push({
          provider: id,
          error: new WebError(
            `configured fallback web provider "${id}" is registered but unavailable`,
            'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
          ),
        })
        continue
      }
      providers.push(provider)
    }

    if (providers.length === 0) throw aggregateSelectionFailure(failures, kind)
    if (kind === 'search') this.applySearchRanker(providers)
    return {
      providers,
      failures,
      primarySelected,
      ...configuredId !== undefined ? { configuredId } : {},
    }
  }

  /**
   * Reorder the search candidates when `searchOrder` is `'quality'` and a
   * ranker is registered. A ranker that drops or duplicates an id is ignored
   * for that call, so the candidate set is never changed — only its order.
   */
  private applySearchRanker(providers: unknown[]): void {
    if (this.config.searchOrder.get() !== 'quality' || this.searchRanker === undefined) return
    const ids = providers.map(provider => (provider as ResolvableProvider).id)
    let ordered: readonly string[]
    try {
      ordered = this.searchRanker.order(ids)
    } catch (error: unknown) {
      this.ctx.logger.warn(`web: search ranker "${this.searchRanker.id}" failed, keeping configured order`)
      this.ctx.logger.warn(error)
      return
    }
    const valid = ids.length === ordered.length && new Set(ordered).size === ids.length
      && ordered.every(id => ids.includes(id))
    if (!valid) {
      this.ctx.logger.warn(`web: search ranker "${this.searchRanker.id}" returned a reordered list that is not a permutation of [${ids.join(', ')}]; keeping configured order`)
      return
    }
    const first = ordered[0]
    if (first !== undefined && first !== ids[0]) {
      this.ctx.logger.debug(`web: search ranker "${this.searchRanker.id}" reordered candidates: ${ordered.join(' → ')}`)
    }
    providers.sort((a, b) => ordered.indexOf((a as ResolvableProvider).id) - ordered.indexOf((b as ResolvableProvider).id))
  }

  /** Emit `web/search-result` for one successful attempt; observer failures are contained. */
  private emitSearchResult(providerId: string, durationMs: number, result: WebSearchResult): void {
    const outcome: WebSearchOutcome = {
      capability: 'search',
      providerId,
      durationMs,
      sourceCount: result.sources.length,
      urls: result.sources.map(source => source.url),
    }
    try {
      this.ctx.emit('web/search-result', outcome)
    } catch (error: unknown) {
      this.ctx.logger.warn('web: a web/search-result listener failed')
      this.ctx.logger.warn(error)
    }
  }

  /** Emit one failover transition without letting an observer veto the operation. */
  private emitProviderFallback(    from: string | undefined,
    to: string,
    error: WebError,
    capability: 'search' | 'fetch',
  ): void {
    try {
      this.ctx.emit('web/provider-fallback', {
        capability,
        ...from === undefined ? {} : { from },
        to,
        error,
      })
    } catch (listenerError: unknown) {
      this.ctx.logger.warn('web: a web/provider-fallback listener failed')
      this.ctx.logger.warn(listenerError)
    }
  }

  /**
   * Retrieve one URL through the selected provider, then through configured
   * `fetchFallbacks` in order when a failure permits switching — the same
   * rules as {@link WebRuntime.search}. Resolves the candidate list at call
   * time with the selection rules above; throws {@link WebError} when no
   * candidate is usable or all fail. A non-2xx response is a result, not a
   * throw. Caller cancellation never switches providers. A provider result the
   * caller rejects through `accept` counts as a fallback-eligible failure
   * (`WEB_FETCH_INSUFFICIENT_CONTENT`), so a thin page from one backend can be
   * retried on the next.
   * @param request - the URL plus retrieval options.
   * @param signal - optional cancellation signal forwarded to the provider.
   * @param accept - optional predicate over a provider result; a rejected result
   *   switches to the next candidate instead of being returned.
   * @returns the first successful, accepted provider's retrieval outcome.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal, accept?: (result: WebFetchResult) => boolean): Promise<WebFetchResult> {
    const plan = this.planProviders('fetch', this.config.fetchProvider.get() ?? this.fetchProviderEnv, this.config.fetchFallbacks.get(), this.fetchProviders)
    if (signal?.aborted === true) {
      throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: signal.reason })
    }
    if (!plan.primarySelected) {
      this.emitProviderFallback(plan.configuredId, plan.providers[0]!.id, plan.failures[0]!.error, 'fetch')
    }

    const failures: ProviderFailure[] = [...plan.failures]
    for (let index = 0; index < plan.providers.length; index += 1) {
      if (signal?.aborted) {
        throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: signal.reason })
      }
      const provider = plan.providers[index]!
      try {
        const startedAt = Date.now()
        diagWeb({ event: 'web-fetch-start', provider: provider.id, url: request.url })
        const result = await provider.fetch(request, signal)
        if (accept !== undefined && !accept(result)) {
          throw new WebError(
            `web fetch provider "${provider.id}" returned insufficient content`,
            'WEB_FETCH_INSUFFICIENT_CONTENT',
          )
        }
        diagWeb({ event: 'web-fetch-ok', provider: provider.id, url: request.url, ms: Date.now() - startedAt })
        return result
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw new WebError('web fetch aborted', 'WEB_ABORTED', { cause: signal.reason })
        }
        const failure = asWebError(error, provider.id, 'fetch')
        diagWeb({ event: 'web-fetch-error', provider: provider.id, url: request.url, code: failure.code })
        failures.push({ provider: provider.id, error: failure })
        const next = plan.providers[index + 1]
        if (next === undefined || !failure.fallbackable) throw aggregateProviderFailure(failures, 'fetch')
        this.emitProviderFallback(provider.id, next.id, failure, 'fetch')
      }
    }
    throw aggregateProviderFailure(failures, 'fetch')
  }

  /**
   * Whether at least one candidate `fetch()` would try can authenticate a fetch
   * made for a model request on the `llmProvider` chat route — the same rules
   * as {@link WebRuntime.searchReady}.
   * @param llmProvider - the provider route id of the model request, when known.
   * @returns false only when every selected candidate reports that it cannot authenticate.
   */
  async fetchReady(llmProvider?: string): Promise<boolean> {
    let plan: CandidatePlan<WebFetchProvider>
    try { plan = this.planProviders('fetch', this.config.fetchProvider.get() ?? this.fetchProviderEnv, this.config.fetchFallbacks.get(), this.fetchProviders) }
    catch (_selectionFailure) { return true /* The operation surfaces the same failure when called. */ }
    for (const provider of plan.providers) {
      if (await provider.ready?.(llmProvider) ?? true) return true
    }
    return false
  }
}

/** One provider failure recorded while resolving or running candidates. */
interface ProviderFailure {
  /** The provider id; absent when the primary selection rule itself failed. */
  readonly provider?: string
  readonly error: WebError
}

/** The ordered candidates and the selection failures that preceded them. */
interface CandidatePlan<P> {
  readonly providers: readonly P[]
  /** Failures from selecting the primary or validating fallback entries. */
  readonly failures: readonly ProviderFailure[]
  /** Whether the primary provider was selected; false when fallbacks start the list. */
  readonly primarySelected: boolean
  /** The configured primary id, when one was supplied. */
  readonly configuredId?: string
}

/** Normalize a thrown provider failure so callers always receive a routable code. */
function asWebError(error: unknown, providerId: string, kind: 'search' | 'fetch'): WebError {
  if (error instanceof WebError) return error
  const detail = error instanceof Error ? error.message : String(error)
  return new WebError(
    `web ${kind} provider "${providerId}" failed: ${detail}`,
    'WEB_PROVIDER_ERROR',
    { cause: error },
  )
}

/**
 * Return the single failure unchanged, or aggregate every failure once multiple
 * candidates or configuration entries have failed.
 */
function aggregateProviderFailure(failures: readonly ProviderFailure[], kind: 'search' | 'fetch'): WebError {
  const [single] = failures
  if (failures.length === 1 && single !== undefined) return single.error
  const detail = failures.length === 0
    ? `no usable ${kind} provider is registered`
    : `all ${kind} providers failed:\n${failures.map(formatFailure).join('\n')}`
  return new WebError(detail, 'WEB_PROVIDER_ERROR', {
    cause: new AggregateError(
      failures.map(failure => failure.error),
      `all ${kind} providers failed`,
    ),
    fallbackable: false,
  })
}

/** Aggregate configuration failures before any provider is called. */
function aggregateSelectionFailure(failures: readonly ProviderFailure[], kind: 'search' | 'fetch'): WebError {
  const [single] = failures
  if (failures.length === 1 && single !== undefined) return single.error
  return new WebError(
    `no usable ${kind} provider is registered:\n${failures.map(formatFailure).join('\n')}`,
    'WEB_PROVIDER_UNAVAILABLE',
    {
      cause: new AggregateError(
        failures.map(failure => failure.error),
        `no usable ${kind} provider is registered`,
      ),
      fallbackable: false,
    },
  )
}

function formatFailure(failure: ProviderFailure): string {
  return `- ${failure.provider ?? 'primary'} (${failure.error.code}): ${failure.error.message}`
}

/** Project one provider to its picker entry, omitting an absent title or description. */
function providerInfo(provider: { readonly id: string; readonly title?: string; readonly description?: WebProviderInfo['description'] }): WebProviderInfo {  return {
    id: provider.id,
    ...provider.title === undefined ? {} : { title: provider.title },
    ...provider.description === undefined ? {} : { description: provider.description },
  }
}

interface ResolvableProvider {
  readonly id: string
  available(): boolean
  ready?(llmProvider: string | undefined): Promise<boolean>
}

/** Resolve the selected provider or throw the matching {@link WebError}. */
function resolveProvider<P extends ResolvableProvider>(selection: Selection<P>): P {
  const { configuredId, providers } = selection
  if (configuredId !== undefined) {
    const provider = providers.get(configuredId)
    if (!provider) {
      throw new WebError(`configured web provider "${configuredId}" is not registered`, 'WEB_PROVIDER_CONFIGURED_MISSING')
    }
    if (!provider.available()) {
      throw new WebError(`configured web provider "${configuredId}" is registered but unavailable`, 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE')
    }
    return provider
  }
  const usable = [...providers.values()].filter(provider => provider.available())
  const [single] = usable
  if (single === undefined) {
    throw new WebError('no usable web provider is registered', 'WEB_PROVIDER_UNAVAILABLE')
  }
  if (usable.length > 1) {
    const ids = usable.map(provider => provider.id).join(', ')
    throw new WebError(`multiple usable web providers are registered (${ids}); configure one explicitly`, 'WEB_PROVIDER_AMBIGUOUS')
  }
  return single
}

/** Enforce `maxResults` on a search result: truncate `sources[]` and flag it. */
function capSources(result: WebSearchResult, maxResults: number | undefined): WebSearchResult {
  if (maxResults === undefined || result.sources.length <= maxResults) return result
  return { ...result, sources: result.sources.slice(0, maxResults), truncated: true }
}

export default WebRuntime
