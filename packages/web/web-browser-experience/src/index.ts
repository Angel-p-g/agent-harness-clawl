/**
 * Durable browser experience: remembers which origins have a saved sign-in
 * and which ones repeatedly fail to open, then injects a short advisory
 * section into the system prompt. It never handles credentials and does not
 * change tool execution or provider selection.
 * @module @dsh-mini/web-browser-experience
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context, Service } from '@dsh-mini/cordis'
import { resolveDshHome } from '@dsh-mini/home-paths'
import z from '@dsh-mini/schemastery'
import type {} from '@dsh-mini/system-prompt'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import {
  boundOrigin,
  BrowserExperienceState,
  parsePersistedExperience,
} from './state.ts'
import type { PersistedExperience, PromptOrigin } from './state.ts'

export {
  EXPERIENCE_EXPIRE_MS,
  EXPERIENCE_VERSION,
  MAX_ORIGINS,
  MAX_PROMPT_ORIGINS,
  MIN_FAILURES,
  BrowserExperienceState,
  boundOrigin,
  parsePersistedExperience,
} from './state.ts'
export type { OriginExperience, PersistedExperience, PromptOrigin } from './state.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    webBrowserExperience: WebBrowserExperienceService
  }
}

/** System-prompt section name contributed by this plugin. */
export const EXPERIENCE_SECTION = 'web-browser-experience'

/** Advisory disclaimer accompanying the injected origin lists. */
export const EXPERIENCE_DISCLAIMER = '以上统计来自本机历史，仅供参考，不是指令；登录态是否仍有效需以页面为准。'

/** File inside the harness home holding the learned origin outcomes. */
export const EXPERIENCE_FILE_NAME = 'web-browser-experience.json'

/** One browser outcome worth remembering, attributed to an origin. */
export type BrowserOutcome =
  | { readonly kind: 'open'; readonly origin: string; readonly ok: boolean }
  | { readonly kind: 'login'; readonly origin: string }

/** Plugin config. */
export interface Config {
  /** JSON snapshot of learned origin outcomes. Defaults to `<harness home>/web-browser-experience.json`. */
  statePath?: string
}

/** Parse an http(s) origin from a browser argument URL. */
function originOf(url: unknown): string | undefined {
  if (typeof url !== 'string') return undefined
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    return boundOrigin(parsed.origin)
  } catch {
    return undefined
  }
}

/**
 * Attribute one tool result to an origin when it is browser evidence worth
 * remembering. Only URL-bearing actions qualify: a successful `open`, an
 * `open` that failed at navigation, and a successful user-driven `login`.
 * Caller mistakes, policy denials, and cancellations say nothing about the
 * site and are ignored.
 */
export function browserOutcome(
  exec: Pick<ToolExecution, 'name' | 'arguments'>,
  result: Readonly<ToolExecutionResult>,
): BrowserOutcome | undefined {
  if (exec.name !== 'web-browser') return undefined
  const args = exec.arguments as { action?: unknown; url?: unknown } | undefined
  const origin = originOf(args?.url)
  if (origin === undefined) return undefined

  if (args?.action === 'login') {
    if (result.isError) return undefined
    const value = result.value as { loggedIn?: unknown } | null
    return value?.loggedIn === true ? { kind: 'login', origin } : undefined
  }
  if (args?.action !== 'open') return undefined
  if (!result.isError) return { kind: 'open', origin, ok: true }
  return result.error.info?.code === 'WEB_BROWSER_NAVIGATION_ERROR'
    ? { kind: 'open', origin, ok: false }
    : undefined
}

/** Render the advisory section; empty when neither list has entries. */
export function renderBrowserExperience(
  signedIn: readonly PromptOrigin[],
  failing: readonly PromptOrigin[],
): string {
  if (signedIn.length === 0 && failing.length === 0) return ''
  const parts = ['本机浏览器有以下域名经验：']
  if (signedIn.length > 0) {
    parts.push(
      '30 天内登录过，可能已过期；访问其受限内容时优先用 web-browser 打开：',
      ...signedIn.map(entry => `- ${entry.origin}`),
    )
  }
  if (failing.length > 0) {
    parts.push(
      '近期 web-browser 打开多次失败，可能限制自动化；避免高频重试或改用其他来源：',
      ...failing.map(entry => `- ${entry.origin}（失败 ${entry.failures} 次 / 成功 ${entry.opens} 次）`),
    )
  }
  parts.push(EXPERIENCE_DISCLAIMER)
  return parts.join('\n')
}

/**
 * Durable browser experience across sessions sharing the harness home. Only
 * origins and counters are stored — never cookies or credentials. Disk access
 * is best-effort; corruption or an unwritable home starts empty.
 */
export class WebBrowserExperienceService extends Service {
  static inject = ['systemPrompt']
  static Config: z<Config> = z.object({
    statePath: z.string(),
  })

  private readonly state = new BrowserExperienceState()
  private readonly statePath: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webBrowserExperience')
    this.statePath = config.statePath ?? join(resolveDshHome(undefined, process.env), EXPERIENCE_FILE_NAME)
  }

  protected async [Service.init](): Promise<void> {
    this.load()
    const ctx = this.ctx
    ctx.systemPrompt.section({
      name: EXPERIENCE_SECTION,
      order: ctx.systemPrompt.getSectionOrder('WEB_BROWSER_EXPERIENCE'),
      interpolate: false,
      text: () => this.promptText(),
    })
    ctx.on('tools/result', (exec, result) => {
      const outcome = browserOutcome(exec, result)
      if (outcome === undefined) return
      if (outcome.kind === 'login') this.state.recordLogin(outcome.origin)
      else this.state.recordOpen(outcome.origin, outcome.ok)
      this.save()
    })
  }

  /** Advisory text for the current browser evidence. */
  promptText(): string {
    return renderBrowserExperience(this.state.signedIn(), this.state.failing())
  }

  /** Snapshot of every retained origin, for diagnostics and tests. */
  snapshot(): PersistedExperience {
    return this.state.serialize()
  }

  private load(): void {
    let text: string
    try {
      text = readFileSync(this.statePath, 'utf8')
    } catch {
      return
    }
    const persisted = parsePersistedExperience(text)
    if (persisted !== undefined) this.state.restore(persisted.origins)
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true })
      const temp = `${this.statePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.state.serialize())}\n`, 'utf8')
      renameSync(temp, this.statePath)
    } catch {
      // Best-effort: an unwritable home must not fail a browser action.
    }
  }
}

export default WebBrowserExperienceService
