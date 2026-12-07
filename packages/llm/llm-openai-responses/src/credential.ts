/** API-key resolution shared by the Responses provider's request path. */
import type { Context } from '@dsh-mini/cordis'
import type { CredentialRef } from '@dsh-mini/credentials'
import { launchEnvironmentOf } from '@dsh-mini/launch-environment'
import { assertUsableApiKey } from '@dsh-mini/llm'

/**
 * Read and validate one API key. An installed credentials service is
 * authoritative, including absence; only deployments without that service
 * read the launch environment. Store and format failures propagate.
 * @param ctx - context providing the credential and launch-environment services.
 * @param ref - credential reference to resolve.
 * @returns the validated key, or undefined when no key is configured.
 */
export async function resolveResponsesApiKey(ctx: Context, ref: CredentialRef): Promise<string | undefined> {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(ref)
    return hit === undefined ? undefined : assertUsableApiKey(hit.value, 'llm-openai-responses', ref)
  }
  const ambient = launchEnvironmentOf(ctx).get(ref)
  return ambient === undefined || ambient.value.length === 0
    ? undefined
    : assertUsableApiKey(ambient.value, 'llm-openai-responses', ref)
}
