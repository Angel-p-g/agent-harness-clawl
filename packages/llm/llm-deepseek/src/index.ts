/** DeepSeek Messages transport, request configuration, and model capabilities. */
import type { Context } from '@dsh-mini/cordis'
import { credentialRef } from '@dsh-mini/credentials'
import { launchEnvironmentOf } from '@dsh-mini/launch-environment'
import { LlmError } from '@dsh-mini/llm'
import { Config, plainOptions, resolveAdapterOptions } from './config.ts'
import { resolveDeepSeekApiKey } from './credential.ts'
import { registerDeepSeekProvider } from './host.ts'
import type { DeepSeekRequestAuth } from './types.ts'

export { deepSeekApiKeyConfigured, rejectDeepSeekAccountToken, resolveDeepSeekAccountToken, resolveDeepSeekApiKey } from './credential.ts'
export { catalogModelFields, deepSeekConfigFields, Config, plainOptions, resolveAdapterOptions, PUBLIC_BASE_URL } from './config.ts'
export type { Options, ResolvedDeepSeekOptions } from './config.ts'
export {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} from './defaults.ts'
export { DeepSeekAdapter } from './adapter.ts'
export type { DeepSeekRequestAuth, DeepSeekAdapterOptions, DeepSeekCatalogModel, DeepSeekConnectionOptions, RequestDefaults } from './types.ts'
export { registerDeepSeekProvider } from './host.ts'

/** Provider route registered by this plugin. */
export const DEFAULT_PROVIDER = 'deepseek'

/** Credential reference read from the launch environment when no store is installed. */
export const DEFAULT_API_KEY_ENV = 'DEEPSEEK_API_KEY'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'llm-deepseek'

/** The model seam this adapter registers into. */
export const inject = ['llm']

/** Register the DeepSeek Messages provider with `ctx.llm`. */
export function apply(ctx: Context, config: Config): void {
  const options = () => resolveAdapterOptions(plainOptions(config), launchEnvironmentOf(ctx))
  const resolveAuth = async (): Promise<DeepSeekRequestAuth> => {
    const ref = credentialRef(DEFAULT_API_KEY_ENV)
    const key = await resolveDeepSeekApiKey(ctx, ref)
    if (key === undefined) {
      throw new LlmError(`llm-deepseek: no API key configured; set ${ref}`, 'AUTH')
    }
    return { headers: { authorization: `Bearer ${key}` } }
  }
  registerDeepSeekProvider(ctx, DEFAULT_PROVIDER, {
    providerName: 'DeepSeek',
    options,
    resolveAuth,
  })
}

