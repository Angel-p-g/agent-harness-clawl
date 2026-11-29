/**
 * Register the direct Tavily Extract API provider with `ctx.web`. Configuration
 * is read per operation, so a settings change reaches the next fetch without
 * re-registering the provider. Readiness checks only whether a credential is
 * configured; it never contacts the network.
 * @module @dsh-mini/web-fetch-tavily
 */

import type { Context, Volatile } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import type { CredentialRef } from '@dsh-mini/credentials'
import z from '@dsh-mini/schemastery'
import { MAX_TIMER_DELAY_MS } from '@dsh-mini/timeout'
import type {} from '@dsh-mini/web'
import { resolveTavilyApiKey, tavilyApiKeyConfigured } from './credential.ts'
import {
  TavilyFetchProvider,
  TAVILY_FETCH_DEFAULT_BASE_URL,
  TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH,
  TAVILY_FETCH_DEFAULT_FORMAT,
  TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  TAVILY_FETCH_DEFAULT_MAX_RETRIES,
  TAVILY_FETCH_DEFAULT_TIMEOUT_MS,
} from './provider.ts'
import type { TavilyFetchProviderOptions } from './provider.ts'

export {
  mapTavilyExtractResponse,
  TavilyFetchProvider,
  TAVILY_FETCH_DEFAULT_BASE_URL,
  TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH,
  TAVILY_FETCH_DEFAULT_FORMAT,
  TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  TAVILY_FETCH_DEFAULT_MAX_RETRIES,
  TAVILY_FETCH_DEFAULT_TIMEOUT_MS,
  TAVILY_FETCH_MAX_URL_LENGTH,
  TAVILY_FETCH_PROVIDER_ID,
} from './provider.ts'
export type {
  TavilyFetchFetch,
  TavilyFetchProviderOptions,
  TavilyFetchSleep,
} from './provider.ts'
export { resolveTavilyApiKey, tavilyApiKeyConfigured } from './credential.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-tavily'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default credential reference. */
const DEFAULT_API_KEY_ENV = 'TAVILY_API_KEY'

/** Plugin config (all defaulted except the literal key). */
export interface Config {
  /** Literal Tavily API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
  apiKey: Volatile<string | undefined>
  /** Credential reference resolved for each fetch; defaults to `TAVILY_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** API root; `/extract` is appended. Defaults to `https://api.tavily.com`. */
  baseURL: Volatile<string>
  /** Total budget for one fetch, including retries. Defaults to 30 seconds. */
  timeoutMs: Volatile<number>
  /** Retries after the first attempt. Defaults to 2. */
  maxRetries: Volatile<number>
  /** Cap on returned content characters. Defaults to 100000. */
  maxContentChars: Volatile<number>
  /** Extraction effort. Defaults to `basic`. */
  extractDepth: Volatile<'basic' | 'advanced'>
  /** Extracted body format. Defaults to `markdown`. */
  format: Volatile<'markdown' | 'text'>
}

export const Config = z.object({
  apiKey: z.string().role('secret').volatile(),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV).volatile(),
  baseURL: z.string().default(TAVILY_FETCH_DEFAULT_BASE_URL).volatile(),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(TAVILY_FETCH_DEFAULT_TIMEOUT_MS).volatile(),
  maxRetries: z.number().step(1).min(0).max(5)
    .default(TAVILY_FETCH_DEFAULT_MAX_RETRIES).volatile(),
  maxContentChars: z.number().step(1).min(1)
    .default(TAVILY_FETCH_DEFAULT_MAX_CONTENT_CHARS).volatile(),
  extractDepth: z.union(['basic', 'advanced'] as const)
    .default(TAVILY_FETCH_DEFAULT_EXTRACT_DEPTH).volatile(),
  format: z.union(['markdown', 'text'] as const)
    .default(TAVILY_FETCH_DEFAULT_FORMAT).volatile(),
})

/** Options for one fetch, with the credential reference readiness reads. */
type FetchOptions = TavilyFetchProviderOptions & { readonly apiKeyEnv: CredentialRef }

/** Config values after the settings schema has resolved every default. */
interface ResolvedConfig {
  readonly apiKey: string | undefined
  readonly apiKeyEnv: string
  readonly baseURL: string
  readonly timeoutMs: number
  readonly maxRetries: number
  readonly maxContentChars: number
  readonly extractDepth: 'basic' | 'advanced'
  readonly format: 'markdown' | 'text'
}

/**
 * Project one resolved settings section into one operation's options.
 * Environment fallbacks stay out of the provider: every value it reads is
 * already fully defaulted.
 */
function resolveOptions(ctx: Context, config: ResolvedConfig): FetchOptions {
  const apiKeyEnv = credentialRef(config.apiKeyEnv)
  const literalApiKey = config.apiKey !== undefined && config.apiKey.trim().length > 0
    ? config.apiKey
    : undefined
  return {
    ...literalApiKey === undefined ? {} : { apiKey: literalApiKey },
    resolveApiKey: () => resolveTavilyApiKey(ctx, apiKeyEnv),
    apiKeyEnv,
    baseURL: config.baseURL,
    timeoutMs: config.timeoutMs,
    maxRetries: config.maxRetries,
    maxContentChars: config.maxContentChars,
    extractDepth: config.extractDepth,
    format: config.format,
  }
}

/**
 * Whether the next fetch would have a credential to send. Only presence is
 * checked; a wrong key or an unreachable endpoint still counts as configured.
 * @param ctx - context providing the credential and environment planes.
 * @param options - options the next fetch would use.
 * @returns whether a literal key or a configured credential reference exists.
 */
async function fetchConfigured(ctx: Context, options: FetchOptions): Promise<boolean> {
  if (options.apiKey !== undefined) return true
  try {
    return await tavilyApiKeyConfigured(ctx, options.apiKeyEnv)
  } catch (_unreadableStore) {
    return false /* A store that cannot be read supplies no key to the fetch either. */
  }
}

/** Register the direct Tavily Extract API provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  const options = (): FetchOptions => resolveOptions(ctx, {
    apiKey: config.apiKey.get(),
    apiKeyEnv: config.apiKeyEnv.get(),
    baseURL: config.baseURL.get(),
    timeoutMs: config.timeoutMs.get(),
    maxRetries: config.maxRetries.get(),
    maxContentChars: config.maxContentChars.get(),
    extractDepth: config.extractDepth.get(),
    format: config.format.get(),
  })
  const provider = new TavilyFetchProvider(options)
  ctx.web.registerFetchProvider({
    id: provider.id,
    title: provider.title,
    description: provider.description,
    available: () => provider.available(),
    ready: () => fetchConfigured(ctx, options()),
    fetch: (request, signal) => provider.fetch(request, signal),
  })
}
