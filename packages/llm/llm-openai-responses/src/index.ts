/**
 * OpenAI Responses API adapter plugin for the model seam.
 * @module @dsh-mini/llm-openai-responses
 */
import type { Context } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import { launchEnvironmentOf } from '@dsh-mini/launch-environment'
import { assertUsableApiKey, LlmError } from '@dsh-mini/llm'
import { resolveAdapterOptions } from './config.ts'
import type { Config as ResponsesConfig } from './config.ts'
import { resolveResponsesApiKey } from './credential.ts'
import { registerResponsesProvider } from './host.ts'

export { ResponsesAdapter } from './adapter.ts'
export { Config, resolveAdapterOptions } from './config.ts'
export type { PlainOptions } from './config.ts'
export { resolveResponsesApiKey } from './credential.ts'
export {
  BASE_URL_ENV,
  DEFAULT_API_KEY_ENV,
  DEFAULT_BASE_URL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_PROVIDER_ID,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  PROVIDER_NAME,
} from './defaults.ts'
export { registerResponsesProvider } from './host.ts'
export { DEFAULT_MODELS } from './models.ts'
export type {
  ResponsesAdapterOptions,
  ResponsesCatalogModel,
  ResponsesConnectionOptions,
} from './types.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-openai-responses'

/** The model seam this adapter registers into. */
export const inject = ['llm']

/** Register this plugin's provider route with `ctx.llm`. */
export function apply(ctx: Context, config: ResponsesConfig): void {
  const options = () => {
    const baseURL = config.baseURL.get()
    const effort = config.reasoningEffort.get()
    const retryPolicy = config.retryPolicy.get()
    return resolveAdapterOptions({
      ...baseURL === undefined ? {} : { baseURL },
      ...effort === undefined ? {} : { reasoningEffort: effort },
      maxTokens: config.maxTokens.get(),
      defaultContextWindow: config.defaultContextWindow.get(),
      models: config.models.get(),
      streamIdleTimeoutMs: config.streamIdleTimeoutMs.get(),
      ...retryPolicy === undefined ? {} : { retryPolicy },
    }, launchEnvironmentOf(ctx))
  }
  const resolveApiKey = async (): Promise<string> => {
    const literal = config.apiKey.get()
    if (literal !== undefined && literal.length > 0) {
      return assertUsableApiKey(literal, 'llm-openai-responses', 'apiKey')
    }
    const ref = credentialRef(config.apiKeyEnv.get())
    const key = await resolveResponsesApiKey(ctx, ref)
    if (key === undefined) {
      throw new LlmError(`llm-openai-responses: no API key configured; set ${ref} or the plugin's apiKey`, 'AUTH')
    }
    return key
  }
  registerResponsesProvider(ctx, config.provider, {
    providerName: config.providerName,
    options,
    resolveApiKey,
  })
}
