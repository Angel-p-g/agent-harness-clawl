/**
 * Self-hosted real-browser provider: Playwright/CDP-driven Chromium with
 * persistent per-profile directories, so login state survives sessions. The
 * user completes sign-in in a headed window; the model only ever sees
 * accessibility projections, never cookies or tokens.
 * @module @dsh-mini/web-browser-playwright
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { BrowserProvider, BrowserFieldAttributes, BrowserSession, BrowserSnapshot, BrowserSnapshotElement, BrowserLoginResult } from '@dsh-mini/web'
import { WebError, browserProtectedFieldReason } from '@dsh-mini/web'

/** Resolved per-call provider config; every field may change between calls. */
export interface PlaywrightBrowserConfig {
  /** Root directory holding one subdirectory per profile. Defaults to `~/.dsh/browser`. */
  readonly profileDir?: string | undefined
  /** Explicit Chromium executable; omitted = the Playwright-managed browser. */
  readonly executablePath?: string | undefined
  /** Run without a visible window. User-driven login needs a headed window. Defaults to false. */
  readonly headless?: boolean | undefined
  /** Navigation budget per page load, in milliseconds. Defaults to 30000. */
  readonly navigationTimeoutMs?: number | undefined
  /** Cap on the visible page text in one snapshot, in characters. Defaults to 20000. */
  readonly snapshotMaxChars?: number | undefined
  /** Cap on interactive elements listed in one snapshot. Defaults to 80. */
  readonly maxSnapshotElements?: number | undefined
  /** How long the user-driven login flow waits before reporting failure. Defaults to 300000. */
  readonly loginTimeoutMs?: number | undefined
  /** Login detection poll interval, in milliseconds. Defaults to 2000. */
  readonly loginPollIntervalMs?: number | undefined
  /** Proxy URL for Chromium; defaults to HTTPS_PROXY/HTTP_PROXY/ALL_PROXY. */
  readonly proxy?: string | undefined
  /** Use a mobile viewport and mobile User-Agent for mobile/dynamic pages. Defaults to false. */
  readonly mobile?: boolean | undefined
}

const DEFAULT_PROFILE_DIR = path.join(homedir(), '.dsh', 'browser')
const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000
const DEFAULT_SNAPSHOT_MAX_CHARS = 20_000
const DEFAULT_MAX_SNAPSHOT_ELEMENTS = 80
const DEFAULT_LOGIN_TIMEOUT_MS = 300_000
const DEFAULT_LOGIN_POLL_INTERVAL_MS = 2_000

export const PLAYWRIGHT_BROWSER_PROVIDER_ID = 'playwright'

/** Document-order selector whose nth matches a snapshot element's `ref`. */
const ELEMENT_SELECTOR = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="textbox"], [role="checkbox"], [role="tab"]'

/** Raw element facts collected in the page; classification happens host-side. */
interface RawElement {
  readonly role: string
  readonly label: string
  readonly url?: string | undefined
  readonly type?: string | undefined
  readonly autocomplete?: string | undefined
  readonly id?: string | undefined
  readonly name?: string | undefined
}

/** Resolved launch options for one profile's persistent context. */
interface LaunchOptions {
  readonly dir: string
  readonly headless: boolean
  readonly executablePath?: string
  readonly proxy?: PlaywrightProxy
  readonly mobile: boolean
}

/** Chromium proxy launch options, with credentials kept out of the server URL. */
export interface PlaywrightProxy {
  readonly server: string
  readonly username?: string
  readonly password?: string
  readonly bypass?: string
}

/** Config after defaults resolve; every read may see a different snapshot. */
export interface ResolvedPlaywrightBrowserConfig {
  readonly profileDir: string
  readonly executablePath?: string
  readonly headless: boolean
  readonly navigationTimeoutMs: number
  readonly snapshotMaxChars: number
  readonly maxSnapshotElements: number
  readonly loginTimeoutMs: number
  readonly loginPollIntervalMs: number
  readonly proxy?: PlaywrightProxy
  readonly mobile: boolean
}

/**
 * Resolve a Chromium proxy from explicit config or the runner's proxy
 * environment. An explicit setting wins; credentials stay separate fields so
 * Playwright never echoes them in `server`.
 */
export function resolvePlaywrightProxy(
  configured: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PlaywrightProxy | undefined {
  const raw = configured?.trim()
    || env.HTTPS_PROXY?.trim() || env.https_proxy?.trim()
    || env.HTTP_PROXY?.trim() || env.http_proxy?.trim()
    || env.ALL_PROXY?.trim() || env.all_proxy?.trim()
  if (raw === undefined || raw === '') return undefined
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//iu.test(raw) ? raw : `http://${raw}`
  let url: URL
  try { url = new URL(withScheme) } catch { return undefined }
  if (url.host === '') return undefined
  const bypass = env.NO_PROXY?.trim() || env.no_proxy?.trim()
  return {
    server: `${url.protocol}//${url.host}`,
    ...url.username === '' ? {} : { username: decodeURIComponent(url.username) },
    ...url.password === '' ? {} : { password: decodeURIComponent(url.password) },
    ...bypass === undefined || bypass === '' ? {} : { bypass },
  }
}

function resolveConfig(config: PlaywrightBrowserConfig): ResolvedPlaywrightBrowserConfig {
  const proxy = resolvePlaywrightProxy(config.proxy)
  return {
    profileDir: config.profileDir ?? DEFAULT_PROFILE_DIR,
    ...config.executablePath !== undefined ? { executablePath: config.executablePath } : {},
    headless: config.headless ?? false,
    navigationTimeoutMs: config.navigationTimeoutMs ?? DEFAULT_NAVIGATION_TIMEOUT_MS,
    snapshotMaxChars: config.snapshotMaxChars ?? DEFAULT_SNAPSHOT_MAX_CHARS,
    maxSnapshotElements: config.maxSnapshotElements ?? DEFAULT_MAX_SNAPSHOT_ELEMENTS,
    loginTimeoutMs: config.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    loginPollIntervalMs: config.loginPollIntervalMs ?? DEFAULT_LOGIN_POLL_INTERVAL_MS,
    ...proxy === undefined ? {} : { proxy },
    mobile: config.mobile ?? false,
  }
}

const MOBILE_USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

function browserContextOptions(mobile: boolean): Record<string, unknown> {
  return mobile
    ? { viewport: { width: 390, height: 844 }, userAgent: MOBILE_USER_AGENT, isMobile: true, hasTouch: true }
    : { viewport: { width: 1280, height: 800 } }
}

function assertHttpUrl(url: string): URL {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new WebError(`invalid browser URL: ${url}`, 'WEB_INVALID_URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebError(`only http(s) URLs can be opened in the browser: ${url}`, 'WEB_INVALID_URL')
  }
  return parsed
}

function asAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

/** Strip explicit `undefined` from element facts so the classifier's optional fields stay absent. */
function fieldAttributes(field: {
  readonly type?: string | undefined
  readonly autocomplete?: string | undefined
  readonly id?: string | undefined
  readonly name?: string | undefined
}): BrowserFieldAttributes {
  return {
    ...field.type !== undefined ? { type: field.type } : {},
    ...field.autocomplete !== undefined ? { autocomplete: field.autocomplete } : {},
    ...field.id !== undefined ? { id: field.id } : {},
    ...field.name !== undefined ? { name: field.name } : {},
  }
}

interface PlaywrightModule {
  // Minimal structural view of the playwright-core surface this provider uses;
  // the real typings come from the package itself when it resolves.
  chromium: {
    launchPersistentContext(dir: string, options: Record<string, unknown>): Promise<PlaywrightContext>
    executablePath(): string
  }
}

interface PlaywrightContext {
  pages(): PlaywrightPage[]
  newPage(): Promise<PlaywrightPage>
  cookies(urls?: string | readonly string[]): Promise<Array<{ name: string }>>
  close(): Promise<void>
}

interface PlaywrightPage {
  url(): string
  title(): Promise<string>
  goto(url: string, options?: Record<string, unknown>): Promise<unknown>
  goBack(options?: Record<string, unknown>): Promise<unknown>
  evaluate<R, A>(pageFunction: (arg: A) => R, arg: A): Promise<R>
  locator(selector: string): PlaywrightLocator
  close(): Promise<void>
}

interface PlaywrightLocator {
  count(): Promise<number>
  nth(index: number): PlaywrightLocator
  click(options?: Record<string, unknown>): Promise<void>
  fill(text: string, options?: Record<string, unknown>): Promise<void>
  evaluate<R>(pageFunction: (element: HTMLElement) => R): Promise<R>
}

/** Structural view of a playwright-core module for the provider's needs. */
type PlaywrightCore = PlaywrightModule

/** Load playwright-core lazily so `available()` stays cheap and synchronous. */
async function loadPlaywright(): Promise<PlaywrightCore> {
  try {
    return await import('playwright-core') as unknown as PlaywrightCore
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new WebError(`playwright-core is not installed: ${detail}`, 'WEB_PROVIDER_ERROR')
  }
}

/** One live persistent-context session. */
class PlaywrightBrowserSession implements BrowserSession {
  readonly id: string
  private context: PlaywrightContext
  private page: PlaywrightPage
  private closed = false

  private constructor(
    private readonly provider: PlaywrightBrowserProvider,
    private launch: LaunchOptions,
    context: PlaywrightContext,
    page: PlaywrightPage,
  ) {
    this.id = `playwright:${launch.dir}`
    this.context = context
    this.page = page
  }

  static async open(provider: PlaywrightBrowserProvider, core: PlaywrightCore, launch: LaunchOptions): Promise<PlaywrightBrowserSession> {
    const context = await core.chromium.launchPersistentContext(launch.dir, {
      headless: launch.headless,
      ...launch.executablePath !== undefined ? { executablePath: launch.executablePath } : {},
      ...launch.proxy !== undefined ? { proxy: launch.proxy } : {},
      ...browserContextOptions(launch.mobile),
    })
    const page = context.pages()[0] ?? await context.newPage()
    return new PlaywrightBrowserSession(provider, launch, context, page)
  }

  private assertOpen(): void {
    if (this.closed) throw new WebError('the browser session is already closed', 'WEB_PROVIDER_ERROR')
  }

  private async freshPage(headless: boolean, signal?: AbortSignal): Promise<void> {
    if (this.launch.headless === headless) return
    this.launch = { ...this.launch, headless }
    await this.context.close()
    const core = await loadPlaywright()
    if (signal?.aborted) throw new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal.reason })
    this.context = await core.chromium.launchPersistentContext(this.launch.dir, {
      headless: this.launch.headless,
      ...this.launch.executablePath !== undefined ? { executablePath: this.launch.executablePath } : {},
      ...this.launch.proxy !== undefined ? { proxy: this.launch.proxy } : {},
      ...browserContextOptions(this.launch.mobile),
    })
    this.page = this.context.pages()[0] ?? await this.context.newPage()
  }

  async open(url: string, signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    assertHttpUrl(url)
    const config = this.provider.currentConfig()
    try {
      await this.page.goto(url, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs })
    } catch (error: unknown) {
      if (asAbortError(error) || signal?.aborted) {
        throw new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal?.reason ?? error })
      }
      throw new WebError(`navigation to ${url} failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_BROWSER_NAVIGATION_ERROR', { cause: error })
    }
    return await this.snapshot(signal)
  }

  async snapshot(signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    void signal
    const config = this.provider.currentConfig()
    const raw = await this.page.evaluate((arg) => {
      const nodes = Array.from(document.querySelectorAll(arg.selector)).slice(0, arg.maxElements)
      const elements: RawElement[] = nodes.map((node) => {
        const element = node as HTMLElement & { href?: string; value?: string; id: string }
        const tag = element.tagName.toLowerCase()
        const role = element.getAttribute('role')
          ?? (tag === 'a' ? 'link'
            : tag === 'select' ? 'select'
              : tag === 'textarea' ? 'textbox'
                : tag === 'input' && element.getAttribute('type') === 'checkbox' ? 'checkbox'
                  : tag === 'input' ? 'textbox'
                    : 'button')
        const label = (element.getAttribute('aria-label')
          || (element.innerText ?? '').trim()
          || element.getAttribute('placeholder')
          || element.value
          || element.getAttribute('alt')
          || '').trim().slice(0, 120)
        return {
          role,
          label,
          url: tag === 'a' && element.href !== undefined && element.href.length > 0 ? element.href : undefined,
          type: element.getAttribute('type') ?? undefined,
          autocomplete: element.getAttribute('autocomplete') ?? undefined,
          id: element.id.length > 0 ? element.id : undefined,
          name: element.getAttribute('name') ?? undefined,
        }
      })
      const text = (document.body?.innerText ?? '').replace(/\n{3,}/gu, '\n\n').slice(0, arg.maxChars)
      return { url: location.href, title: document.title, text, elements }
    }, { selector: ELEMENT_SELECTOR, maxElements: config.maxSnapshotElements, maxChars: config.snapshotMaxChars })
    return {
      url: raw.url,
      title: raw.title,
      text: raw.text,
      elements: raw.elements.map((element, ref): BrowserSnapshotElement => {
        const reason = browserProtectedFieldReason(fieldAttributes(element))
        return {
          ref,
          role: element.role,
          label: element.label,
          ...element.url !== undefined ? { url: element.url } : {},
          ...reason !== undefined ? { protected: reason } : {},
        }
      }),
    }
  }

  private locatorFor(ref: number): PlaywrightLocator {
    if (!Number.isInteger(ref) || ref < 0) {
      throw new WebError(`element ref must be a non-negative integer, got ${ref}`, 'WEB_BROWSER_REF_INVALID')
    }
    return this.page.locator(ELEMENT_SELECTOR).nth(ref)
  }

  private async requireElement(ref: number): Promise<PlaywrightLocator> {
    const locator = this.locatorFor(ref)
    if (await locator.count() === 0) {
      throw new WebError(`element ref ${ref} does not exist on the current page; take a fresh snapshot first`, 'WEB_BROWSER_REF_INVALID')
    }
    return locator
  }

  async click(ref: number, signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    const locator = await this.requireElement(ref)
    const config = this.provider.currentConfig()
    try {
      await locator.click({ timeout: config.navigationTimeoutMs })
    } catch (error: unknown) {
      if (asAbortError(error) || signal?.aborted) {
        throw new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal?.reason ?? error })
      }
      throw new WebError(`click on ref ${ref} failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_BROWSER_NAVIGATION_ERROR', { cause: error })
    }
    return await this.snapshot(signal)
  }

  async type(ref: number, text: string, signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    const locator = await this.requireElement(ref)
    const attrs = await locator.evaluate((element) => ({
      type: element.getAttribute('type') ?? undefined,
      autocomplete: element.getAttribute('autocomplete') ?? undefined,
      id: element.id.length > 0 ? element.id : undefined,
      name: element.getAttribute('name') ?? undefined,
    }))
    const reason = browserProtectedFieldReason(fieldAttributes(attrs))
    if (reason !== undefined) {
      throw new WebError(
        `ref ${ref} 是${reason}：登录凭据（手机号、验证码、密码）由用户亲自输入，请引导用户执行 login 动作，不要代填。`,
        'WEB_BROWSER_FIELD_PROTECTED',
      )
    }
    const config = this.provider.currentConfig()
    try {
      await locator.fill(text, { timeout: config.navigationTimeoutMs })
    } catch (error: unknown) {
      if (asAbortError(error) || signal?.aborted) {
        throw new WebError('browser action aborted', 'WEB_ABORTED', { cause: signal?.reason ?? error })
      }
      throw new WebError(`typing into ref ${ref} failed: ${error instanceof Error ? error.message : String(error)}`, 'WEB_BROWSER_NAVIGATION_ERROR', { cause: error })
    }
    return await this.snapshot(signal)
  }

  async scroll(amount: number, signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    await this.page.evaluate((pixels) => { window.scrollBy(0, pixels) }, amount)
    return await this.snapshot(signal)
  }

  async back(signal?: AbortSignal): Promise<BrowserSnapshot> {
    this.assertOpen()
    const config = this.provider.currentConfig()
    const returned = await this.page.goBack({ timeout: config.navigationTimeoutMs })
    if (returned === null) {
      throw new WebError('there is no earlier history entry to go back to', 'WEB_BROWSER_NAVIGATION_ERROR')
    }
    return await this.snapshot(signal)
  }

  async login(url: string, timeoutMs: number, signal?: AbortSignal): Promise<BrowserLoginResult> {
    this.assertOpen()
    const parsed = assertHttpUrl(url)
    const config = this.provider.currentConfig()
    // A visible window is the whole point: the user completes the phone/code
    // verification themselves. A headless session relaunches headed on the same
    // persistent profile, so the saved login state lands in this session.
    await this.freshPage(false, signal)
    await this.open(url, signal)
    const loginUrl = this.page.url()
    const cookiesBefore = (await this.context.cookies(url)).length
    const deadline = Date.now() + Math.min(timeoutMs, config.loginTimeoutMs)
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new WebError('login flow aborted', 'WEB_ABORTED', { cause: signal.reason })
      }
      await new Promise(resolve => setTimeout(resolve, config.loginPollIntervalMs))
      const cookies = (await this.context.cookies(url)).length
      if (cookies > cookiesBefore || this.page.url() !== loginUrl) {
        return { loggedIn: true, domain: parsed.hostname, message: '已登录，会话档案已保存，可直接访问需要登录态的公开页面。' }
      }
    }
    return { loggedIn: false, domain: parsed.hostname, message: '登录未在时限内完成，会话仍未登录；可重试 login 或改用免登录页面。' }
  }

  async close(signal?: AbortSignal): Promise<void> {
    void signal
    if (this.closed) return
    this.closed = true
    this.provider.releaseProfile(this.launch.dir)
    await this.context.close()
  }
}

/**
 * The Playwright/CDP browser provider. One active session per profile
 * directory (Chromium's persistent-context singleton lock); opening a second
 * session on the same profile fails with a clear error instead of an obscure
 * launcher crash.
 */
export class PlaywrightBrowserProvider implements BrowserProvider {
  readonly id = PLAYWRIGHT_BROWSER_PROVIDER_ID
  readonly title = 'Real Browser (Playwright)'
  readonly description = {
    en: 'A real Chromium driven through Playwright. Best for fast-changing pages a scrape cache may miss; user-driven sign-in keeps login state in a local profile. Obey platform rate limits; never bulk-scrape.',
    'zh-CN': '由 Playwright 驱动的真实 Chromium，适合抓取缓存可能过期的动态页面；登录由用户在窗口中亲自完成并保存在本地档案。请遵守平台访问频率限制，不做批量抓取。',
  }

  private readonly activeProfiles = new Set<string>()

  constructor(private readonly resolveConfig: () => PlaywrightBrowserConfig) {}

  currentConfig(): ResolvedPlaywrightBrowserConfig {
    return resolveConfig(this.resolveConfig())
  }

  available(): boolean {
    return this.currentConfig().profileDir.length > 0
  }

  /**
   * Whether opening a session would launch at all: playwright-core resolves and
   * a Chromium binary exists (the configured executable, else the managed one).
   */
  async ready(_llmProvider?: string | undefined): Promise<boolean> {
    try {
      const config = this.currentConfig()
      if (config.executablePath !== undefined) return existsSync(config.executablePath)
      const core = await loadPlaywright()
      const executable = core.chromium.executablePath()
      return typeof executable === 'string' && executable.length > 0 && existsSync(executable)
    } catch {
      return false
    }
  }

  async openSession(options?: { readonly profile?: string; readonly headed?: boolean }): Promise<BrowserSession> {
    const config = this.currentConfig()
    const dir = path.join(config.profileDir, options?.profile ?? 'default')
    if (this.activeProfiles.has(dir)) {
      throw new WebError(
        `browser profile "${options?.profile ?? 'default'}" already has an active session; reuse it or close it first`,
        'WEB_PROVIDER_ERROR',
      )
    }
    const core = await loadPlaywright()
    const launch: LaunchOptions = {
      dir,
      headless: options?.headed === true ? false : config.headless,
      ...config.executablePath !== undefined ? { executablePath: config.executablePath } : {},
      ...config.proxy !== undefined ? { proxy: config.proxy } : {},
      mobile: config.mobile,
    }
    const session = await PlaywrightBrowserSession.open(this, core, launch)
    this.activeProfiles.add(dir)
    return session
  }

  releaseProfile(dir: string): void {
    this.activeProfiles.delete(dir)
  }
}
