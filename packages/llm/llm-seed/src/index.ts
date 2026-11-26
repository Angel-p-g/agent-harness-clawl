/**
 * Doubao Seed (Volcengine Ark) adapter plugin for the model seam.
 * @module @dsh-mini/llm-seed
 */
import type { Context } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import { launchEnvironmentOf } from '@dsh-mini/launch-environment'
import { assertUsableApiKey, LlmError } from '@dsh-mini/llm'
import { resolveAdapterOptions } from './config.ts'
import type { Config as SeedConfig } from './config.ts'
import { resolveSeedApiKey } from './credential.ts'
import { PROVIDER_NAME } from './defaults.ts'
import { registerSeedProvider } from './host.ts'

export { SeedAdapter } from './adapter.ts'
export { Config, resolveAdapterOptions } from './config.ts'
export type { PlainOptions } from './config.ts'
export { resolveSeedApiKey } from './credential.ts'
export {
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  PROVIDER_NAME,
} from './defaults.ts'
export { registerSeedProvider } from './host.ts'
export { DEFAULT_MODELS } from './models.ts'
export type { SeedAdapterOptions, SeedCatalogModel, SeedConnectionOptions } from './types.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-seed'

/** The model seam this adapter registers into. */
export const inject = ['llm']

/** Register this plugin's provider route with `ctx.llm`. */
export function apply(ctx: Context, config: SeedConfig): void {
  const options = () => {
    const baseURL = config.baseURL.get()
    const thinking = config.thinking.get()
    const retryPolicy = config.retryPolicy.get()
    return resolveAdapterOptions({
      ...baseURL === undefined ? {} : { baseURL },
      ...thinking === undefined ? {} : { thinking },
      maxTokens: config.maxTokens.get(),
      defaultContextWindow: config.defaultContextWindow.get(),
      models: config.models.get(),
      streamIdleTimeoutMs: config.streamIdleTimeoutMs.get(),
      ...retryPolicy === undefined ? {} : { retryPolicy },
    }, launchEnvironmentOf(ctx))
  }
  const resolveApiKey = async (): Promise<string> => {
    const literal = config.apiKey.get()
    if (literal !== undefined && literal.length > 0) return assertUsableApiKey(literal, 'llm-seed', 'apiKey')
    const ref = credentialRef(config.apiKeyEnv.get())
    const key = await resolveSeedApiKey(ctx, ref)
    if (key === undefined) {
      throw new LlmError(`llm-seed: no API key configured; set ${ref} or the plugin's apiKey`, 'AUTH')
    }
    return key
  }
  registerSeedProvider(ctx, config.provider, { providerName: PROVIDER_NAME, options, resolveApiKey })
}
