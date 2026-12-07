/** API-key resolution shared by the Firecrawl fetch provider's request and readiness paths. */
import type { Context } from '@dsh-mini/cordis'
import type { CredentialRef } from '@dsh-mini/credentials'
import { launchEnvironmentOf } from '@dsh-mini/launch-environment'
import { assertUsableApiKey } from '@dsh-mini/llm'

/**
 * Read and validate one API key. An installed credentials service is
 * authoritative, including absence; only deployments without that service
 * read the launch environment, which the CLI fills from `.env` at startup.
 * @param ctx - context providing the credential and launch-environment services.
 * @param ref - credential reference to resolve.
 * @returns the validated key, or undefined when no key is configured.
 */
export async function resolveFirecrawlApiKey(
  ctx: Context,
  ref: CredentialRef,
): Promise<string | undefined> {
  const credentials = ctx.get('credentials')
  if (credentials !== undefined) {
    const hit = await credentials.resolve(ref)
    return hit === undefined ? undefined : assertUsableApiKey(hit.value, 'web-fetch-firecrawl', ref)
  }
  const ambient = launchEnvironmentOf(ctx).get(ref)
  return ambient === undefined || ambient.value.length === 0
    ? undefined
    : assertUsableApiKey(ambient.value, 'web-fetch-firecrawl', ref)
}

/**
 * Check key presence without resolving a credential-store value or validating
 * its format. Store failures propagate.
 * @param ctx - context providing the credential and launch-environment services.
 * @param ref - credential reference to inspect.
 * @returns whether the authoritative credential source reports a configured key.
 */
export async function firecrawlApiKeyConfigured(
  ctx: Context,
  ref: CredentialRef,
): Promise<boolean> {
  const credentials = ctx.get('credentials')
  return credentials === undefined
    ? (launchEnvironmentOf(ctx).get(ref)?.value.length ?? 0) > 0
    : (await credentials.describe(ref)).configured
}
