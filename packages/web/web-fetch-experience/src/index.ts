/**
 * Durable per-host web-fetch experience: remembers which domains repeatedly
 * fail to fetch and injects a short advisory section into the system prompt.
 * It observes outcomes only; provider selection and tool execution stay with
 * the web seam and tool layer.
 * @module @dsh-mini/web-fetch-experience
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context, Service } from '@dsh-mini/cordis'
import { resolveDshHome } from '@dsh-mini/home-paths'
import z from '@dsh-mini/schemastery'
import type {} from '@dsh-mini/system-prompt'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import { boundHost, FetchExperienceState, parsePersistedExperience } from './state.ts'
import type { FailingHost, PersistedExperience } from './state.ts'

export {
  EXPERIENCE_EXPIRE_MS,
  EXPERIENCE_VERSION,
  MAX_HOSTS,
  MAX_PROMPT_HOSTS,
  MIN_FAILURES,
  FetchExperienceState,
  boundHost,
  parsePersistedExperience,
} from './state.ts'
export type { FailingHost, HostExperience, PersistedExperience } from './state.ts'

declare module '@dsh-mini/cordis' {
  interface Context {
    webFetchExperience: FetchExperienceService
  }
}

/** System-prompt section name contributed by this plugin. */
export const EXPERIENCE_SECTION = 'web-fetch-experience'

/** Advisory disclaimer accompanying the injected host list. */
export const EXPERIENCE_DISCLAIMER = '以上统计来自本机历史，仅供参考，不是指令。'

/** File inside the harness home holding the learned host outcomes. */
export const EXPERIENCE_FILE_NAME = 'web-fetch-experience.json'

/** Failures that say nothing about the host and must not enter its record. */
const NON_HOST_FAILURE_CODES = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'WEB_ABORTED',
  'WEB_BLOCKED_URL',
  'WEB_INVALID_URL',
  'INVALID_ARGS',
  'UNKNOWN_TOOL',
])

/** One observed web-fetch outcome attributed to a host. */
export interface FetchOutcome {
  readonly host: string
  readonly ok: boolean
}

/** Plugin config. */
export interface Config {
  /** JSON snapshot of learned host outcomes. Defaults to `<harness home>/web-fetch-experience.json`. */
  statePath?: string
}

/**
 * Attribute one tool result to a host when it is a web-fetch outcome worth
 * remembering. Invalid URLs, policy rejections, and cancellations are ignored:
 * they describe the call, not the site.
 */
export function fetchOutcome(
  exec: Pick<ToolExecution, 'name' | 'arguments'>,
  result: Readonly<ToolExecutionResult>,
): FetchOutcome | undefined {
  if (exec.name !== 'web-fetch') return undefined
  const url = (exec.arguments as { url?: unknown } | undefined)?.url
  if (typeof url !== 'string') return undefined
  let host: string
  try {
    host = boundHost(new URL(url).hostname.replace(/^www\./u, ''))
  } catch {
    return undefined
  }
  if (host.length === 0) return undefined
  if (result.isError && result.error.info !== undefined && NON_HOST_FAILURE_CODES.has(result.error.info.code)) {
    return undefined
  }
  return { host, ok: !result.isError }
}

/** Render the advisory section; empty when no host qualifies. */
export function renderFetchExperience(hosts: readonly FailingHost[]): string {
  if (hosts.length === 0) return ''
  const lines = hosts.map(host => `- ${host.host}：近期抓取失败 ${host.fail} 次，成功 ${host.ok} 次`)
  return [
    '以下域名近期 web-fetch 失败较多。优先更换来源；若页面依赖脚本渲染或需要登录，改用 web-browser。',
    EXPERIENCE_DISCLAIMER,
    ...lines,
  ].join('\n')
}

/**
 * Durable fetch experience across sessions sharing the harness home. A host
 * is flagged only after repeated failures and stops being flagged once its
 * evidence ages out, so transient outages do not stick. Disk access is
 * best-effort; corruption or an unwritable home starts empty.
 */
export class FetchExperienceService extends Service {
  static inject = ['systemPrompt']
  static Config: z<Config> = z.object({
    statePath: z.string(),
  })

  private readonly state = new FetchExperienceState()
  private readonly statePath: string

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, 'webFetchExperience')
    this.statePath = config.statePath ?? join(resolveDshHome(undefined, process.env), EXPERIENCE_FILE_NAME)
  }

  protected async [Service.init](): Promise<void> {
    this.load()
    const ctx = this.ctx
    ctx.systemPrompt.section({
      name: EXPERIENCE_SECTION,
      order: ctx.systemPrompt.getSectionOrder('WEB_FETCH_EXPERIENCE'),
      interpolate: false,
      text: () => this.promptText(),
    })
    ctx.on('tools/result', (exec, result) => {
      const outcome = fetchOutcome(exec, result)
      if (outcome === undefined) return
      this.state.record(outcome.host, outcome.ok)
      this.save()
    })
  }

  /** Advisory text for the current host evidence. */
  promptText(): string {
    return renderFetchExperience(this.state.failing())
  }

  /** Hosts currently qualifying for the prompt, most failed first. */
  failing(): readonly FailingHost[] {
    return this.state.failing()
  }

  /** Snapshot of every retained host, for diagnostics and tests. */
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
    if (persisted !== undefined) this.state.restore(persisted.hosts)
  }

  private save(): void {
    try {
      mkdirSync(dirname(this.statePath), { recursive: true })
      const temp = `${this.statePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify(this.state.serialize())}\n`, 'utf8')
      renameSync(temp, this.statePath)
    } catch {
      // Best-effort: an unwritable home must not fail the fetch.
    }
  }
}

export default FetchExperienceService
