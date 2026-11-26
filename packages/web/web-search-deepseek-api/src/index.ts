/**
 * Register the direct DeepSeek Search API provider with `ctx.web`. Configuration
 * is read per operation, so a settings change reaches the next search without
 * re-registering the provider. Readiness checks only whether a credential is
 * configured; it never contacts the network.
 * @module @dsh-mini/web-search-deepseek-api
 */

import type { Context, Volatile } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import type { CredentialRef } from '@dsh-mini/credentials'
import { deepSeekApiKeyConfigured, resolveDeepSeekApiKey } from '@dsh-mini/llm-deepseek'
import z from '@dsh-mini/schemastery'
import { MAX_TIMER_DELAY_MS } from '@dsh-mini/timeout'
import type {} from '@dsh-mini/web'
import {
  DeepSeekSearchApiProvider,
  DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL,
  DEEPSEEK_SEARCH_API_DEFAULT_MAX_RETRIES,
  DEEPSEEK_SEARCH_API_DEFAULT_TIMEOUT_MS,
} from './provider.ts'
import type { DeepSeekSearchApiProviderOptions } from './provider.ts'

export {
  DeepSeekSearchApiProvider,
  DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL,
  DEEPSEEK_SEARCH_API_DEFAULT_MAX_RETRIES,
  DEEPSEEK_SEARCH_API_DEFAULT_TIMEOUT_MS,
  DEEPSEEK_SEARCH_API_PROVIDER_ID,
  mapDeepSeekSearchResponse,
} from './provider.ts'
export type {
  DeepSeekSearchApiFetch,
  DeepSeekSearchApiProviderOptions,
  DeepSeekSearchApiSleep,
} from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-deepseek-api'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default credential reference. */
const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Plugin config (all defaulted except the literal key). */
export interface Config {
  /** Literal DeepSeek API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
  apiKey: Volatile<string | undefined>
  /** Credential reference resolved for each search; defaults to `DEEPSEEK_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** API root; `/v1/tools/search` is appended. Defaults to `https://api.deepseek.com`. */
  baseURL: Volatile<string>
  /** Total budget for one search, including retries. Defaults to 30 seconds. */
  timeoutMs: Volatile<number>
  /** Retries after the first attempt. Defaults to 2. */
  maxRetries: Volatile<number>
}

export const Config = z.object({
  apiKey: z.string().role('secret').volatile(),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV).volatile(),
  baseURL: z.string().default(DEEPSEEK_SEARCH_API_DEFAULT_BASE_URL).volatile(),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(DEEPSEEK_SEARCH_API_DEFAULT_TIMEOUT_MS).volatile(),
  maxRetries: z.number().step(1).min(0).max(5)
    .default(DEEPSEEK_SEARCH_API_DEFAULT_MAX_RETRIES).volatile(),
})

/** Options for one search, with the credential reference readiness reads. */
type SearchOptions = DeepSeekSearchApiProviderOptions & { readonly apiKeyEnv: CredentialRef }

/** Config values after the settings schema has resolved every default. */
interface ResolvedConfig {
  readonly apiKey: string | undefined
  readonly apiKeyEnv: string
  readonly baseURL: string
  readonly timeoutMs: number
  readonly maxRetries: number
}

/**
 * Project one resolved settings section into one operation's options.
 * Environment fallbacks stay out of the provider: every value it reads is
 * already fully defaulted.
 */
function resolveOptions(ctx: Context, config: ResolvedConfig): SearchOptions {
  const apiKeyEnv = credentialRef(config.apiKeyEnv)
  const literalApiKey = config.apiKey !== undefined && config.apiKey.length > 0
    ? config.apiKey
    : undefined
  return {
    ...literalApiKey === undefined ? {} : { apiKey: literalApiKey },
    resolveApiKey: () => resolveDeepSeekApiKey(ctx, apiKeyEnv),
    apiKeyEnv,
    baseURL: config.baseURL,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
  }
}

/**
 * Whether the next search would have a credential to send. Only presence is
 * checked; a wrong key or an unreachable endpoint still counts as configured.
 * @param ctx - context providing the credential and environment planes.
 * @param options - options the next search would use.
 * @returns whether a literal key or a configured credential reference exists.
 */
async function searchConfigured(ctx: Context, options: SearchOptions): Promise<boolean> {
  if (options.apiKey !== undefined) return true
  try {
    return await deepSeekApiKeyConfigured(ctx, options.apiKeyEnv)
  } catch (_unreadableStore) {
    return false /* A store that cannot be read supplies no key to the search either. */
  }
}

/** Register the direct DeepSeek Search API provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  const options = (): SearchOptions => resolveOptions(ctx, {
    apiKey: config.apiKey.get(),
    apiKeyEnv: config.apiKeyEnv.get(),
    baseURL: config.baseURL.get(),
    timeoutMs: config.timeoutMs.get(),
    maxRetries: config.maxRetries.get(),
  })
  const provider = new DeepSeekSearchApiProvider(options)
  ctx.web.registerSearchProvider({
    id: provider.id,
    title: provider.title,
    description: provider.description,
    available: () => provider.available(),
    ready: () => searchConfigured(ctx, options()),
    search: (request, signal) => provider.search(request, signal),
  })
}
