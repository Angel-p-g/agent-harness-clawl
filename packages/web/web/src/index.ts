/**
 * Service Definition for the web access capability seam (`ctx.web`): registries and provider-selecting execution for search and
 * fetch. Duplicate ids are rejected. At execution time, a configured provider must exist and
 * be usable; without one, exactly one usable provider is required, so selection never depends
 * on registration order.
 * @module @deepseek-ai/dsh-web
 */

import { Context, type Volatile } from '@dsh-mini/cordis'
import { Remote, TypertRemoteService } from '@dsh-mini/typert-protocol'
import z from '@dsh-mini/schemastery'
import type {
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderInfo,
  WebProviderList,
  WebSearchProvider,
  WebSearchRequest,
  WebSearchResult,
} from './types.ts'
import { WebError } from './types.ts'

export {
  WebError,
} from './types.ts'
export type {
  WebErrorOptions,
  WebFetchBody,
  WebFetchProvider,
  WebFetchRequest,
  WebFetchResult,
  WebProviderFallback,
  WebProviderInfo,
  WebProviderList,
  WebSearchProvider,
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
 * provider auto-selects). `searchFallbacks` is an explicit ordered list tried
 * after search's primary provider fails in a fallback-eligible way.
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
 * Search additionally supports an explicit ordered `searchFallbacks` list. The
 * primary is tried first; when its selection is unusable or its execution fails
 * with a fallback-eligible {@link WebError}, each fallback in order is tried
 * until one succeeds. Invalid query errors and caller cancellation never
 * switch providers. No fallback is implicit: an empty list preserves the
 * single-provider semantics above.
 */
export class WebRuntime extends TypertRemoteService {
  /**
   * Provider selection config. Operational env overrides feed the SAME fields:
   * `$DSH_WEB_SEARCH_PROVIDER` / `$DSH_WEB_FETCH_PROVIDER` are equivalent to
   * `searchProvider` / `fetchProvider` and are NOT a hidden priority chain.
   */
  static Config = z.object({
    searchProvider: z.string().volatile(),
    searchFallbacks: z.array(z.string()).default([]).volatile(),
    fetchProvider: z.string().volatile(),
  })

  private searchProviders = new Map<string, WebSearchProvider>()
  private fetchProviders = new Map<string, WebFetchProvider>()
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

  private registerProvider<P extends { readonly id: string }>(store: Map<string, P>, provider: P): () => void {
    if (store.has(provider.id)) {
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
  @Remote
  listProviders(): WebProviderList {
    return {
      search: [...this.searchProviders.values()].map(providerInfo),
      fetch: [...this.fetchProviders.values()].map(providerInfo),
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
    const plan = this.planSearchProviders()
    if (signal?.aborted === true) {
      throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
    }
    if (!plan.primarySelected) {
      this.emitProviderFallback(plan.configuredId, plan.providers[0]!.id, plan.failures[0]!.error)
    }

    const failures: SearchFailure[] = [...plan.failures]
    for (let index = 0; index < plan.providers.length; index += 1) {
      if (signal?.aborted) {
        throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
      }
      const provider = plan.providers[index]!
      try {
        const result = await provider.search(request, signal)
        return capSources(result, request.maxResults)
      } catch (error: unknown) {
        if (signal?.aborted) {
          throw new WebError('web search aborted', 'WEB_ABORTED', { cause: signal.reason })
        }
        const failure = asWebError(error, provider.id)
        failures.push({ provider: provider.id, error: failure })
        const next = plan.providers[index + 1]
        if (next === undefined || !failure.fallbackable) throw aggregateSearchFailure(failures)
        this.emitProviderFallback(provider.id, next.id, failure)
      }
    }
    throw aggregateSearchFailure(failures)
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
    let plan: SearchCandidatePlan
    try { plan = this.planSearchProviders() }
    catch (_selectionFailure) { return true /* The operation surfaces the same failure when called. */ }
    for (const provider of plan.providers) {
      if (await provider.ready?.(llmProvider) ?? true) return true
    }
    return false
  }

  /**
   * Resolve the ordered search candidates. A primary selection failure and
   * invalid fallback entries are collected for the final aggregate error so
   * the user can see which configuration entries were skipped.
   */
  private planSearchProviders(): SearchCandidatePlan {
    const configuredId = this.config.searchProvider.get() ?? this.searchProviderEnv
    const providers: WebSearchProvider[] = []
    const failures: SearchFailure[] = []
    let primary: WebSearchProvider | undefined
    let primarySelected = false
    try {
      primary = resolveProvider({
        providers: this.searchProviders,
        ...configuredId !== undefined ? { configuredId } : {},
      })
      providers.push(primary)
      primarySelected = true
    } catch (error: unknown) {
      failures.push({
        ...configuredId === undefined ? {} : { provider: configuredId },
        error: asWebError(error, configuredId ?? 'search'),
      })
    }

    for (const id of new Set(this.config.searchFallbacks.get())) {
      if (id === primary?.id) continue
      const provider = this.searchProviders.get(id)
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

    if (providers.length === 0) throw aggregateSelectionFailure(failures)
    return {
      providers,
      failures,
      primarySelected,
      ...configuredId !== undefined ? { configuredId } : {},
    }
  }

  /** Emit one failover transition without letting an observer veto the search. */
  private emitProviderFallback(from: string | undefined, to: string, error: WebError): void {
    try {
      this.ctx.emit('web/provider-fallback', {
        capability: 'search',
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
   * Retrieve one URL through the selected provider. Resolves the provider at
   * call time with the selection rules above; throws {@link WebError} when the
   * capability cannot run. A non-2xx response is a result, not a throw.
   * @param request - the URL plus retrieval options.
   * @param signal - optional cancellation signal forwarded to the provider.
   * @returns the retrieval outcome; non-2xx responses resolve descriptively.
   */
  async fetch(request: WebFetchRequest, signal?: AbortSignal): Promise<WebFetchResult> {
    return await this.selectFetchProvider().fetch(request, signal)
  }

  /**
   * Whether the provider `fetch()` would select can authenticate a fetch made for a
   * model request on the `llmProvider` chat route. Asks only that provider's `ready()`;
   * one without `ready()` counts as ready. Makes no network calls. A selection failure
   * answers true, because `fetch()` reports that failure as a structured `WebError`.
   * @param llmProvider - the provider route id of the model request, when known.
   * @returns false only when the selected provider reports that it cannot authenticate.
   */
  async fetchReady(llmProvider?: string): Promise<boolean> {
    return await selectedProviderReady(() => this.selectFetchProvider(), llmProvider)
  }

  /** Select the fetch provider with the rules above, throwing the matching {@link WebError}. */
  private selectFetchProvider(): WebFetchProvider {
    const configuredId = this.config.fetchProvider.get() ?? this.fetchProviderEnv
    return resolveProvider({
      providers: this.fetchProviders,
      ...configuredId !== undefined ? { configuredId } : {},
    })
  }
}

/** One provider failure recorded while resolving or running search candidates. */
interface SearchFailure {
  /** The provider id; absent when the primary selection rule itself failed. */
  readonly provider?: string
  readonly error: WebError
}

/** The ordered search candidates and the selection failures that preceded them. */
interface SearchCandidatePlan {
  readonly providers: readonly WebSearchProvider[]
  /** Failures from selecting the primary or validating fallback entries. */
  readonly failures: readonly SearchFailure[]
  /** Whether the primary provider was selected; false when fallbacks start the list. */
  readonly primarySelected: boolean
  /** The configured primary id, when one was supplied. */
  readonly configuredId?: string
}

/** Normalize a thrown provider failure so callers always receive a routable code. */
function asWebError(error: unknown, providerId: string): WebError {
  if (error instanceof WebError) return error
  const detail = error instanceof Error ? error.message : String(error)
  return new WebError(
    `web search provider "${providerId}" failed: ${detail}`,
    'WEB_PROVIDER_ERROR',
    { cause: error },
  )
}

/**
 * Return the single failure unchanged, or aggregate every failure once multiple
 * candidates or configuration entries have failed.
 */
function aggregateSearchFailure(failures: readonly SearchFailure[]): WebError {
  const [single] = failures
  if (failures.length === 1 && single !== undefined) return single.error
  const detail = failures.length === 0
    ? 'no usable search provider is registered'
    : `all search providers failed:\n${failures.map(formatFailure).join('\n')}`
  return new WebError(detail, 'WEB_PROVIDER_ERROR', {
    cause: new AggregateError(
      failures.map(failure => failure.error),
      'all search providers failed',
    ),
    fallbackable: false,
  })
}

/** Aggregate configuration failures before any provider is called. */
function aggregateSelectionFailure(failures: readonly SearchFailure[]): WebError {
  const [single] = failures
  if (failures.length === 1 && single !== undefined) return single.error
  return new WebError(
    `no usable search provider is registered:\n${failures.map(formatFailure).join('\n')}`,
    'WEB_PROVIDER_UNAVAILABLE',
    {
      cause: new AggregateError(
        failures.map(failure => failure.error),
        'no usable search provider is registered',
      ),
      fallbackable: false,
    },
  )
}

function formatFailure(failure: SearchFailure): string {
  return `- ${failure.provider ?? 'primary'} (${failure.error.code}): ${failure.error.message}`
}

/** Project one provider to its picker entry, omitting an absent title or description. */
function providerInfo(provider: WebSearchProvider | WebFetchProvider): WebProviderInfo {  return {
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

/**
 * Ask the provider an operation selects whether it can authenticate for one chat route.
 * @param select - the operation's selection; throws its {@link WebError} when no provider qualifies.
 * @param llmProvider - the provider route id of the model request, when known.
 * @returns the provider's answer; true when it has no `ready()` or selection fails, because the
 *   operation reports that failure itself.
 */
async function selectedProviderReady(select: () => ResolvableProvider, llmProvider: string | undefined): Promise<boolean> {
  let provider: ResolvableProvider
  try { provider = select() }
  catch (_selectionFailure) { return true /* The operation surfaces the same failure when called. */ }
  return await provider.ready?.(llmProvider) ?? true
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
