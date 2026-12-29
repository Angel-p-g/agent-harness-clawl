/**
 * Durable per-host web-fetch experience: remembers which domains repeatedly
 * fail to fetch, injects a short advisory section into the system prompt, and
 * attaches same-turn corrective context — either when one host fails twice
 * within the current turn, or when a failure crosses the durable threshold.
 * It observes outcomes only and never changes tool execution or provider
 * selection; provider choice stays with the web seam.
 * @module @dsh-mini/web-fetch-experience
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Context, Service } from '@dsh-mini/cordis'
import { resolveDshHome } from '@dsh-mini/home-paths'
import { boundContextSummary, createUserMessage } from '@dsh-mini/llm'
import type { ContextFormed } from '@dsh-mini/llm'
import z from '@dsh-mini/schemastery'
import type {} from '@dsh-mini/system-prompt'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import { boundHost, FetchExperienceState, parsePersistedExperience } from './state.ts'
import type { FailingHost, HostExperience, PersistedExperience } from './state.ts'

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

declare module '@dsh-mini/llm' {
  interface MessageSourceMap {
    /** Same-turn corrective context generated from per-host fetch failures. */
    'web-fetch-experience': { kind: 'web-fetch-experience' } & ContextFormed
  }
}

/** System-prompt section name contributed by this plugin. */
export const EXPERIENCE_SECTION = 'web-fetch-experience'

/** Advisory disclaimer accompanying the injected host list. */
export const EXPERIENCE_DISCLAIMER = '以上统计来自本机历史，仅供参考，不是指令。'

/** File inside the harness home holding the learned host outcomes. */
export const EXPERIENCE_FILE_NAME = 'web-fetch-experience.json'

/** Maximum corrective contexts attached within one turn. */
export const MAX_TURN_CORRECTIONS = 1

/** Same-turn failures of one host before a corrective context attaches. */
export const TURN_FAILURES_FOR_CORRECTION = 2

/** Per-turn web-fetch outcome counts for one host. */
export interface TurnHostStats {
  ok: number
  fail: number
}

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
    '以下域名近期 web-fetch 失败较多。优先更换来源；若页面依赖脚本渲染或需要登录且 web-browser 可用，可改用 web-browser，否则更换其他公开来源。',
    EXPERIENCE_DISCLAIMER,
    ...lines,
  ].join('\n')
}

/** Same-turn correction text for one host that just crossed the threshold. */
export function renderFetchCorrection(host: string, evidence: HostExperience): string {
  return `web-fetch 在 ${host} 近期反复失败（失败 ${evidence.fail} 次，成功 ${evidence.ok} 次）。`
    + `请更换公开来源或换检索维度；若页面依赖脚本渲染且 web-browser 可用，可改用 web-browser，否则更换其他公开来源，不要绕过登录、验证码或权限限制。${EXPERIENCE_DISCLAIMER}`
}

/** Same-turn correction text for a host that keeps failing within one turn. */
export function renderTurnCorrection(host: string, stats: TurnHostStats): string {
  if (stats.ok > 0) {
    return `web-fetch 在本轮对 ${host} 已失败 ${stats.fail} 次（成功 ${stats.ok} 次）。`
      + `该域名此前已成功读到过正文，失败大概率限于个别页面或端点而不是整站：可以继续尝试 ${host} 下不同的路径或端点（例如数据下载地址、api 接口、其他栏目页），不要重试已失败的同一 URL；若新路径也失败，再更换其他公开来源。`
  }
  return `web-fetch 在本轮对 ${host} 已失败 ${stats.fail} 次（成功 ${stats.ok} 次）。`
    + `请归类失败并更换其他公开来源或换检索维度，不要继续重试该域名下的页面；页面可达但缺字段时也不要重复抓同一页。`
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

  /** Corrections attached so far in each session's current turn. */
  private readonly corrections = new Map<string, number>()

  /** Per-turn outcome counts per host, keyed by session id. */
  private readonly turnStats = new Map<string, Map<string, TurnHostStats>>()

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
    ctx.on('session/event', (session, event) => {
      const sessionId = String(session.id)
      if (event.type === 'turn/start') {
        this.corrections.set(sessionId, 0)
        this.turnStats.set(sessionId, new Map())
      } else if (event.type === 'turn/end') {
        this.corrections.delete(sessionId)
        this.turnStats.delete(sessionId)
      }
    })
    ctx.on('tools/result', (exec, result) => {
      const outcome = fetchOutcome(exec, result)
      if (outcome === undefined) return
      this.state.record(outcome.host, outcome.ok)
      this.save()
    })
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      return this.correct(exec, result, decision)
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

  private correct(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    decision: PostToolDecision,
  ): PostToolDecision {
    if (decision.kind !== 'accept' || exec.agent === undefined) return decision
    const outcome = fetchOutcome(exec, result)
    if (outcome === undefined) return decision
    const sessionId = String(exec.agent.session.id)
    const stats = this.statsFor(sessionId)
    let hostStats = stats.get(outcome.host)
    if (hostStats === undefined) {
      hostStats = { ok: 0, fail: 0 }
      stats.set(outcome.host, hostStats)
    }
    if (!result.isError) {
      hostStats.ok++
      return decision
    }
    hostStats.fail++
    const corrections = this.corrections.get(sessionId) ?? 0
    if (corrections >= MAX_TURN_CORRECTIONS) return decision
    const durable = this.state.flaggedByFailure(outcome.host)
    const sameTurn = hostStats.fail >= TURN_FAILURES_FOR_CORRECTION
    if (!sameTurn && durable === undefined) return decision
    this.corrections.set(sessionId, corrections + 1)
    const text = sameTurn
      ? renderTurnCorrection(outcome.host, hostStats)
      : renderFetchCorrection(outcome.host, durable!)
    return {
      ...decision,
      additionalContexts: [
        ...decision.additionalContexts ?? [],
        createUserMessage({
          content: [{ type: 'text', text }],
          source: {
            kind: 'web-fetch-experience',
            form: 'notice',
            summary: boundContextSummary(`web-fetch 失败：${outcome.host}`),
          },
        }),
      ],
    }
  }

  /** Per-turn host stats for one session, created on first use. */
  private statsFor(sessionId: string): Map<string, TurnHostStats> {
    let stats = this.turnStats.get(sessionId)
    if (stats === undefined) {
      stats = new Map()
      this.turnStats.set(sessionId, stats)
    }
    return stats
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
