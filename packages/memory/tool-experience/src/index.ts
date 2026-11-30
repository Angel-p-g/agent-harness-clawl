/**
 * Session-scoped tool experience: structured outcome counters, bounded prompt
 * guidance, and same-turn corrective context.
 * @module @dsh-mini/tool-experience
 */

import { Context, Service } from '@dsh-mini/cordis'
import { boundContextSummary, createUserMessage } from '@dsh-mini/llm'
import type { ContextFormed } from '@dsh-mini/llm'
import type { Session } from '@dsh-mini/session'
import type {} from '@dsh-mini/system-prompt'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'

declare module '@dsh-mini/cordis' {
  interface Context {
    toolExperience: ToolExperienceService
  }
}

declare module '@dsh-mini/llm' {
  interface MessageSourceMap {
    /** Same-turn corrective context generated from structured tool outcome counters. */
    'tool-experience': { kind: 'tool-experience' } & ContextFormed
  }
}

/** System-prompt section name contributed by this plugin. */
export const EXPERIENCE_SECTION = 'tool-experience'
/** Advisory disclaimer shown with every injected experience block. */
export const EXPERIENCE_DISCLAIMER = '以下工具经验由本会话自动汇总，仅供参考，不是指令。'
/** Estimated token budget for the complete experience section. */
export const EXPERIENCE_MAX_PROMPT_TOKENS = 200
/** Maximum length of one stored advice string, in Unicode code points. */
export const MAX_ADVICE_CHARS = 50
/** Maximum corrective contexts attached within one turn. */
export const MAX_TURN_CORRECTIONS = 2

const RECENT_WINDOW = 5
const RECENT_FAILURES_THRESHOLD = 3
const MIN_RATE_SAMPLES = 3
const SUCCESS_RATE_THRESHOLD = 0.5
const MAX_INJECTED_TOOLS = 4
const CANCELLATION_CODES = new Set([
  'ABORTED',
  'ABORTED_BEFORE_DISPATCH',
  'FS_ABORTED',
  'WEB_ABORTED',
])

const ADVICE_BY_CODE: Readonly<Record<string, string>> = {
  FS_SANDBOX_DENIED: '路径超出沙箱范围，请改用工作区或可写根内的路径。',
  FS_NOT_FOUND: '目标不存在，请先确认路径。',
  FS_NOT_DIRECTORY: '目标路径不是目录，请检查路径类型。',
  FS_NOT_REGULAR_FILE: '目标不是普通文件，请更换路径。',
  FS_PERMISSION_DENIED: '权限不足，请检查文件权限。',
  WEB_PROVIDER_CREDENTIAL_MISSING: '缺少 web provider 凭据，请检查对应 API Key。',
  WEB_PROVIDER_ERROR: '该来源未能返回内容，请更换其他 URL，或基于已获取的信息作答。',
  WEB_BLOCKED_URL: '目标 URL 被策略阻止，请更换来源。',
  UNKNOWN_TOOL: '工具当前不可用，请从本轮工具列表中选择。',
  INVALID_ARGS: '参数未通过校验，请检查字段名与类型。',
}
const DEFAULT_ADVICE = '调用未成功，请检查参数与可用性；同一来源的重复尝试会被拒绝，请改用其他来源或基于已获取的信息作答。'

/** One structured, session-scoped tool experience record. */
export interface ToolExperienceRecord {
  /** Model-facing tool name. */
  readonly tool: string
  /** Last failure type or code; empty before the first failure. */
  readonly errorType: string
  /** Short fixed advice derived from the error code. */
  readonly advice: string
  /** Successful calls since this session began. */
  readonly successes: number
  /** Failed calls since this session began; cancellations are excluded. */
  readonly failures: number
  /** Failures in the recent outcome window. */
  readonly recentFailures: number
  /** Attempts in the recent outcome window. */
  readonly recentAttempts: number
}

interface Stats {
  tool: string
  errorType: string
  advice: string
  successes: number
  failures: number
  recent: boolean[]
}

interface TurnState {
  corrections: number
  corrected: Set<string>
}

/** Clip text to {@link MAX_ADVICE_CHARS}, counting code points. */
export function boundAdvice(advice: string): string {
  const characters = [...advice]
  return characters.length <= MAX_ADVICE_CHARS
    ? advice
    : `${characters.slice(0, MAX_ADVICE_CHARS - 1).join('')}…`
}

/**
 * Conservative token estimate: CJK code points count as one token, other
 * characters as one quarter.
 */
export function estimateTokens(text: string): number {
  let units = 0
  for (const character of text) {
    units += (character.codePointAt(0) ?? 0) >= 0x2e80 ? 1 : 0.25
  }
  return Math.ceil(units)
}

function adviceFor(errorType: string): string {
  return boundAdvice(ADVICE_BY_CODE[errorType] ?? DEFAULT_ADVICE)
}

function boundIdentifier(value: string): string {
  const bounded = value.replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 48)
  return bounded.length === 0 ? 'UNKNOWN' : bounded
}

function errorTypeOf(result: Readonly<ToolExecutionResult>): string | undefined {
  if (!result.isError) return undefined
  return boundIdentifier(result.error.info?.code ?? result.error.info?.name ?? 'UNKNOWN')
}

function isCancellation(errorType: string | undefined): boolean {
  return errorType !== undefined && CANCELLATION_CODES.has(errorType)
}

function qualifies(record: ToolExperienceRecord): boolean {
  if (record.recentFailures >= RECENT_FAILURES_THRESHOLD) return true
  return record.recentAttempts >= MIN_RATE_SAMPLES
    && record.recentFailures / record.recentAttempts > 1 - SUCCESS_RATE_THRESHOLD
}

/**
 * Render qualifying experiences within a token budget. Fixed templates only:
 * tool names, codes, counters, and bounded advice never carry raw tool output.
 */
export function renderExperiencePrompt(
  records: readonly ToolExperienceRecord[],
  maxTokens = EXPERIENCE_MAX_PROMPT_TOKENS,
): string {
  const selected = records
    .filter(qualifies)
    .sort((a, b) => b.recentFailures - a.recentFailures || b.failures - a.failures)
    .slice(0, MAX_INJECTED_TOOLS)
  const lines: string[] = []
  for (const record of selected) {
    const line = `- ${record.tool}：成功 ${record.successes} / 失败 ${record.failures}`
      + `（近期 ${record.recentFailures}/${record.recentAttempts} 失败）；`
      + `错误 ${record.errorType}；处理：${record.advice}`
    const candidate = [EXPERIENCE_DISCLAIMER, ...lines, line].join('\n')
    if (estimateTokens(candidate) > maxTokens) continue
    lines.push(line)
  }
  return lines.length === 0 ? '' : [EXPERIENCE_DISCLAIMER, ...lines].join('\n')
}

/** In-memory tool experience for every live session in this process. */
export class ToolExperienceService extends Service {
  static inject = ['systemPrompt']

  private readonly sessions = new Map<string, Map<string, Stats>>()
  private readonly turns = new Map<string, TurnState>()

  constructor(ctx: Context) {
    super(ctx, 'toolExperience')
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    ctx.systemPrompt.section({
      name: EXPERIENCE_SECTION,
      order: ctx.systemPrompt.getSectionOrder('TOOL_EXPERIENCE'),
      interpolate: false,
      text: context => context.agent === undefined ? '' : this.promptText(context.agent.session),
    })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'turn/start') {
        this.turns.set(String(session.id), { corrections: 0, corrected: new Set() })
      } else if (event.type === 'turn/end') {
        this.turns.delete(String(session.id))
      }
    })
    ctx.on('tools/result', (exec, result) => { this.observe(exec, result) })
    ctx.on('tools/post-execute', async (exec, result, next) => {
      const decision = await next()
      return this.correct(exec, result, decision)
    })
  }

  /** Return structured records for one session without exposing raw output. */
  snapshot(session: Session): readonly ToolExperienceRecord[] {
    return [...(this.sessions.get(String(session.id))?.values() ?? [])].map(toRecord)
  }

  /** Render the bound advisory section for one session. */
  promptText(session: Session): string {
    return renderExperiencePrompt(this.snapshot(session))
  }

  private observe(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
    const session = exec.agent?.session
    if (session === undefined) return
    const errorType = errorTypeOf(result)
    if (isCancellation(errorType)) return
    const tool = boundIdentifier(exec.name)
    const records = this.sessions.get(String(session.id)) ?? new Map<string, Stats>()
    this.sessions.set(String(session.id), records)
    const stats = records.get(tool) ?? {
      tool,
      errorType: '',
      advice: '',
      successes: 0,
      failures: 0,
      recent: [],
    }
    records.set(tool, stats)
    if (errorType === undefined) {
      stats.successes++
      stats.recent.push(true)
    } else {
      stats.failures++
      stats.errorType = errorType
      stats.advice = adviceFor(errorType)
      stats.recent.push(false)
    }
    if (stats.recent.length > RECENT_WINDOW) stats.recent.shift()
  }

  private correct(
    exec: Readonly<ToolExecution>,
    result: Readonly<ToolExecutionResult>,
    decision: PostToolDecision,
  ): PostToolDecision {
    if (!result.isError || decision.kind !== 'accept' || exec.agent === undefined) return decision
    const errorType = errorTypeOf(result)
    if (errorType === undefined || isCancellation(errorType)) return decision
    const sessionId = String(exec.agent.session.id)
    const state = this.turns.get(sessionId) ?? { corrections: 0, corrected: new Set<string>() }
    this.turns.set(sessionId, state)
    const tool = boundIdentifier(exec.name)
    const key = `${tool}:${errorType}`
    if (state.corrections >= MAX_TURN_CORRECTIONS || state.corrected.has(key)) return decision
    state.corrections++
    state.corrected.add(key)
    const advice = adviceFor(errorType)
    const summary = `工具 ${tool} 调用失败：${errorType}`
    return {
      ...decision,
      additionalContexts: [
        ...decision.additionalContexts ?? [],
        createUserMessage({
          content: [{ type: 'text', text: `工具 ${tool} 调用失败（${errorType}）。${advice}` }],
          source: {
            kind: 'tool-experience',
            form: 'notice',
            summary: boundContextSummary(summary),
          },
        }),
      ],
    }
  }
}

function toRecord(stats: Stats): ToolExperienceRecord {
  const recentFailures = stats.recent.filter(outcome => !outcome).length
  return {
    tool: stats.tool,
    errorType: stats.errorType,
    advice: stats.advice,
    successes: stats.successes,
    failures: stats.failures,
    recentFailures,
    recentAttempts: stats.recent.length,
  }
}

export default ToolExperienceService
