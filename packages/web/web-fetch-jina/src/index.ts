/**
 * Register the Jina Reader provider with `ctx.web`. Configuration is read per
 * operation, so a settings change reaches the next fetch without re-registering
 * the provider. The key is optional: without one the reader serves requests
 * keylessly under a per-IP rate limit, so readiness never depends on a
 * credential.
 * @module @dsh-mini/web-fetch-jina
 */

import type { Context, Volatile } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import type { CredentialRef } from '@dsh-mini/credentials'
import z from '@dsh-mini/schemastery'
import { MAX_TIMER_DELAY_MS } from '@dsh-mini/timeout'
import type {} from '@dsh-mini/web'
import { resolveJinaApiKey } from './credential.ts'
import {
  JinaFetchProvider,
  JINA_FETCH_DEFAULT_BASE_URL,
  JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  JINA_FETCH_DEFAULT_TIMEOUT_MS,
} from './provider.ts'
import type { JinaFetchProviderOptions } from './provider.ts'

export {
  JinaFetchProvider,
  JINA_FETCH_DEFAULT_BASE_URL,
  JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS,
  JINA_FETCH_DEFAULT_TIMEOUT_MS,
  JINA_FETCH_MAX_URL_LENGTH,
  JINA_FETCH_PROVIDER_ID,
} from './provider.ts'
export type { JinaFetchFetch, JinaFetchProviderOptions } from './provider.ts'
export { resolveJinaApiKey } from './credential.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-fetch-jina'

/** The web seam this provider registers into. */
export const inject = ['web']

/** Default credential reference. */
const DEFAULT_API_KEY_ENV = 'JINA_API_KEY'

/** Plugin config (all defaulted except the literal key). */
export interface Config {
  /** Literal Jina API key; prefer {@link apiKeyEnv} so no secret enters configuration files. */
  apiKey: Volatile<string | undefined>
  /** Credential reference resolved for each fetch; defaults to `JINA_API_KEY`. */
  apiKeyEnv: Volatile<string>
  /** Reader root; the target URL is appended. Defaults to `https://r.jina.ai`. */
  baseURL: Volatile<string>
  /** Total budget for one fetch. Defaults to 30 seconds. */
  timeoutMs: Volatile<number>
  /** Cap on returned content characters. Defaults to 100000. */
  maxContentChars: Volatile<number>
}

export const Config = z.object({
  apiKey: z.string().role('secret').volatile(),
  apiKeyEnv: z.string().role('credential-ref').default(DEFAULT_API_KEY_ENV).volatile(),
  baseURL: z.string().default(JINA_FETCH_DEFAULT_BASE_URL).volatile(),
  timeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS)
    .default(JINA_FETCH_DEFAULT_TIMEOUT_MS).volatile(),
  maxContentChars: z.number().step(1).min(1)
    .default(JINA_FETCH_DEFAULT_MAX_CONTENT_CHARS).volatile(),
})

/** Options for one fetch, with the credential reference readiness reads. */
type FetchOptions = JinaFetchProviderOptions & { readonly apiKeyEnv: CredentialRef }

/** Config values after the settings schema has resolved every default. */
interface ResolvedConfig {
  readonly apiKey: string | undefined
  readonly apiKeyEnv: string
  readonly baseURL: string
  readonly timeoutMs: number
  readonly maxContentChars: number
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
    resolveApiKey: () => resolveJinaApiKey(ctx, apiKeyEnv),
    apiKeyEnv,
    baseURL: config.baseURL,
    timeoutMs: config.timeoutMs,
    maxContentChars: config.maxContentChars,
  }
}

/** Register the Jina Reader provider with `ctx.web`. */
export function apply(ctx: Context, config: Config): void {
  const options = (): FetchOptions => resolveOptions(ctx, {
    apiKey: config.apiKey.get(),
    apiKeyEnv: config.apiKeyEnv.get(),
    baseURL: config.baseURL.get(),
    timeoutMs: config.timeoutMs.get(),
    maxContentChars: config.maxContentChars.get(),
  })
  const provider = new JinaFetchProvider(options)
  ctx.web.registerFetchProvider({
    id: provider.id,
    title: provider.title,
    description: provider.description,
    available: () => provider.available(),
    ready: () => Promise.resolve(provider.available()),
    fetch: (request, signal) => provider.fetch(request, signal),
  })
}
