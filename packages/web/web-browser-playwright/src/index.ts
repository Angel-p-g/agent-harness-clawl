/**
 * Cordis plugin exposing the Playwright real-browser provider on the web seam.
 * The provider is registered as long as its profile directory is configured;
 * whether a browser can actually launch is answered by `ready()`, which the
 * seam's `browserReady()` consults before admitting the `web-browser` tool.
 * @module @dsh-mini/web-browser-playwright
 */

import type { Context, Volatile } from '@dsh-mini/cordis'
import z from '@dsh-mini/schemastery'
import type {} from '@dsh-mini/web'
import { PlaywrightBrowserProvider } from './provider.ts'
import type { PlaywrightBrowserConfig } from './provider.ts'

export { PLAYWRIGHT_BROWSER_PROVIDER_ID, PlaywrightBrowserProvider, resolvePlaywrightProxy } from './provider.ts'
export type { PlaywrightBrowserConfig, PlaywrightProxy, ResolvedPlaywrightBrowserConfig } from './provider.ts'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-browser-playwright'

/** Services required by the plugin. */
export const inject = ['web']

/** Plugin config; every field is read per operation, so changes apply live. */
export interface Config {
  /** Root directory holding one subdirectory per profile. Defaults to `~/.dsh/browser`. */
  profileDir: Volatile<string | undefined>
  /** Explicit Chromium executable; omitted = the Playwright-managed browser. */
  executablePath: Volatile<string | undefined>
  /** Run without a visible window. User-driven login needs a headed window. Defaults to false. */
  headless: Volatile<boolean | undefined>
  /** Navigation budget per page load, in milliseconds. Defaults to 30000. */
  navigationTimeoutMs: Volatile<number | undefined>
  /** Cap on the visible page text in one snapshot, in characters. Defaults to 20000. */
  snapshotMaxChars: Volatile<number | undefined>
  /** Cap on interactive elements listed in one snapshot. Defaults to 80. */
  maxSnapshotElements: Volatile<number | undefined>
  /** How long the user-driven login flow waits before reporting failure. Defaults to 300000. */
  loginTimeoutMs: Volatile<number | undefined>
  /** Login detection poll interval, in milliseconds. Defaults to 2000. */
  loginPollIntervalMs: Volatile<number | undefined>
  /** Proxy URL for Chromium; omitted = HTTPS_PROXY/HTTP_PROXY/ALL_PROXY from the environment. */
  proxy: Volatile<string | undefined>
  /** Mobile viewport and User-Agent for mobile/dynamic pages. Defaults to false. */
  mobile: Volatile<boolean | undefined>
}

export const Config = z.object({
  profileDir: z.string().volatile(),
  executablePath: z.string().volatile(),
  headless: z.boolean().volatile(),
  navigationTimeoutMs: z.number().volatile(),
  snapshotMaxChars: z.number().volatile(),
  maxSnapshotElements: z.number().volatile(),
  loginTimeoutMs: z.number().volatile(),
  loginPollIntervalMs: z.number().volatile(),
  proxy: z.string().volatile(),
  mobile: z.boolean().volatile(),
})

/** Register the provider; effect-scoped, unregistered on plugin dispose. */
export function apply(ctx: Context, config: Config): void {
  const current = (): PlaywrightBrowserConfig => ({
    profileDir: config.profileDir.get(),
    executablePath: config.executablePath.get(),
    headless: config.headless.get(),
    navigationTimeoutMs: config.navigationTimeoutMs.get(),
    snapshotMaxChars: config.snapshotMaxChars.get(),
    maxSnapshotElements: config.maxSnapshotElements.get(),
    loginTimeoutMs: config.loginTimeoutMs.get(),
    loginPollIntervalMs: config.loginPollIntervalMs.get(),
    proxy: config.proxy.get(),
    mobile: config.mobile.get(),
  })
  ctx.web.registerBrowserProvider(new PlaywrightBrowserProvider(current))
}
