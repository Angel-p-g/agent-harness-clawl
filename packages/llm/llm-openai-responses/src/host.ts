/** Shared Host wiring for the OpenAI Responses adapter. */
import type { Context } from '@dsh-mini/cordis'
import type {} from '@dsh-mini/cordis-plugin-loader'
import type {} from '@dsh-mini/llm'
import type {} from '@dsh-mini/settings'
import { deepEqualJson } from '@dsh-mini/util-values'
import { ResponsesAdapter } from './adapter.ts'
import type { ResponsesAdapterOptions } from './types.ts'

/**
 * Register one provider with live retry policy and optional settings presentation.
 * @param ctx - provider plugin lifetime with the LLM registry injected.
 * @param provider - exact route owned by this plugin.
 * @param dependencies - provider-owned credential and configuration callbacks.
 */
export function registerResponsesProvider(ctx: Context, provider: string, dependencies: ResponsesAdapterOptions): void {
  ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
  const adapter = new ResponsesAdapter(dependencies)
  const registration = ctx.llm.registerAdapter([provider], adapter)
  let registeredPolicy = dependencies.options().retryPolicy
  ctx.on('loader/volatile-update', () => {
    let policy: typeof registeredPolicy
    try { policy = dependencies.options().retryPolicy } catch (error) {
      ctx.logger.warn(error)
      return
    }
    if (deepEqualJson(policy, registeredPolicy)) return
    registration.replace([provider])
    registeredPolicy = policy
  })
}
