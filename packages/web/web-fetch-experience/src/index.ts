/**
 * Durable per-host web-fetch experience: remembers which domains repeatedly
 * fail to fetch, injects a short advisory section into the system prompt, and
 * attaches same-turn corrective context when a failure crosses the threshold.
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

/** Same-turn correction text for one host that just crossed the threshold. */
export function renderFetchCorrection(host: string, evidence: HostExperience): string {
  return `web-fetch 在 ${host} 近期反复失败（失败 ${evidence.fail} 次，成功 ${evidence.ok} 次）。`
    + `请更换来源；若页面依赖脚本渲染或需要登录，改用 web-browser。${EXPERIENCE_DISCLAIMER}`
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
      if (event.type === 'turn/start') {
        this.corrections.set(String(session.id), 0)
      } else if (event.type === 'turn/end') {
        this.corrections.delete(String(session.id))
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
    if (!result.isError || decision.kind !== 'accept' || exec.agent === undefined) return decision
    const outcome = fetchOutcome(exec, result)
    if (outcome === undefined || outcome.ok) return decision
    const evidence = this.state.flaggedByFailure(outcome.host)
    if (evidence === undefined) return decision
    const sessionId = String(exec.agent.session.id)
    const corrections = this.corrections.get(sessionId) ?? 0
    if (corrections >= MAX_TURN_CORRECTIONS) return decision
    this.corrections.set(sessionId, corrections + 1)
    return {
      ...decision,
      additionalContexts: [
        ...decision.additionalContexts ?? [],
        createUserMessage({
          content: [{ type: 'text', text: renderFetchCorrection(outcome.host, evidence) }],
          source: {
            kind: 'web-fetch-experience',
            form: 'notice',
            summary: boundContextSummary(`web-fetch 失败：${outcome.host}`),
          },
        }),
      ],
    }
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
