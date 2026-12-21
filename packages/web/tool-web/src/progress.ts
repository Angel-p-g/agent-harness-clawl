/**
 * Same-turn research progress monitor. Counts web research rounds and injects
 * a short notice when the agent keeps searching with the same angle: first a
 * prompt to rephrase or switch strategy, then a prompt to stop broad searching
 * and answer from what it has read. A fetch that lands on a login, captcha, or
 * error page gets its own immediate notice to switch sources, so the agent
 * learns the wall from the result instead of from a static rule. It observes
 * results only and never blocks a call; the hard call budget stays with the
 * host.
 * @module @dsh-mini/tool-web/progress
 */

import { boundContextSummary, createUserMessage } from '@dsh-mini/llm'
import type { ContextFormed, UserMessage } from '@dsh-mini/llm'
import type { ToolExecution, ToolExecutionResult } from '@dsh-mini/tools'
import { fetchMetaFromResult } from './fetch.ts'
import type { WebFetchPageKind } from './fetch.ts'

declare module '@dsh-mini/llm' {
  interface MessageSourceMap {
    /** Same-turn guidance after repeated or fruitless web research. */
    'web-search-progress': { kind: 'web-search-progress' } & ContextFormed
  }
}

/** Research rounds before the first “change the angle” notice. */
export const PROGRESS_NUDGE_AFTER_SEARCHES = 3

/** Web-tool calls before the “stop broad searching” notice. */
export const PROGRESS_STOP_AFTER_WEB_CALLS = 8

/** Notices allowed in one turn: one angle change, one stop. */
export const MAX_PROGRESS_NUDGES = 2

/** Fetch-wall notices allowed in one turn: the page kinds repeat themselves otherwise. */
export const MAX_FETCH_WALL_NOTICES = 1

/** Page kinds that mean the fetch returned no usable article text. */
const FETCH_WALL_KINDS = new Set<WebFetchPageKind>(['login', 'captcha', 'error'])

/** Short labels for the fetch-wall notice summary. */
const FETCH_WALL_LABELS: Record<'login' | 'captcha' | 'error', string> = {
  login: '登录墙',
  captcha: '人机验证',
  error: '错误或受限',
}

const WEB_TOOLS = new Set(['web-search', 'web-fetch', 'web-evidence', 'web-extract', 'web-browser'])
const RESEARCH_TOOLS = new Set(['web-search', 'web-evidence'])

/** Exact instruction for the first interruption. */
export const PROGRESS_ANGLE_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你已经进行了多轮联网检索。如果题目所需事实已经在已读正文中，请立即作答；否则不要再重复同一组查询。换一个角度：改用引号、同义词、英文名或原文措辞，加 site: 限定，从已知实体反向查找；若 web-browser 可用，也可用它打开被反爬或需要脚本渲染的页面，否则改用其他公开来源。实时计数（关注者、回答数、粉丝数）必须读平台当前主页或公开接口，旧文章里的数字只是快照。最多再尝试 2 次，不要继续堆叠同类查询。'

/** Exact instruction for the final interruption. */
export const PROGRESS_STOP_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】联网调用已经很多。停止大范围检索，只允许再尝试一个与前面不同的来源（或可用的 web-browser）；如果仍没有直接证据，请基于已经读到正文的来源，第一行给出最可信候选并标注“推断（置信度：中/低）”，再用一句话说明未核实字段；不要只写“无法确定”。不要再重复已经失败或已经读过的页面。'

/** Exact instruction when a fetch lands on a login, verification, or access-limited page. */
export const FETCH_WALL_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】刚才抓取的页面被归类为登录墙、人机验证或错误/访问受限页，不是有效正文。下一步请换公开来源核实（检索摘要只能作线索，改读同一主题的其他公开页面或公开接口），不要重试该页面、同域名其他页面或它跳转到的链接，也不要绕过登录、验证码或权限限制；无法取得时说明被拦截并基于已读来源作答。'

interface TurnProgress {
  webCalls: number
  searches: number
  nudges: number
  fetchNotices: number
  queries: Set<string>
}

function emptyProgress(): TurnProgress {
  return { webCalls: 0, searches: 0, nudges: 0, fetchNotices: 0, queries: new Set() }
}

/** Normalize a query so whitespace and case changes still count as repeats. */
export function normalizeProgressQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/gu, ' ')
}

function queriesOf(exec: Pick<ToolExecution, 'name' | 'arguments'>): string[] {
  if (!RESEARCH_TOOLS.has(exec.name)) return []
  const queries = (exec.arguments as { queries?: unknown } | undefined)?.queries
  if (!Array.isArray(queries)) return []
  return queries.filter((query): query is string => typeof query === 'string' && query.trim().length > 0)
}

function message(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: {
      kind: 'web-search-progress',
      form: 'notice',
      summary: boundContextSummary(summary),
    },
  })
}

/** The fetch-wall page kind when a success result carries one, else `undefined`. */
function fetchWallKind(result: ToolExecutionResult): 'login' | 'captcha' | 'error' | undefined {
  if (result.isError) return undefined
  const pageKind = fetchMetaFromResult(result.meta)?.pageKind
  return pageKind !== undefined && FETCH_WALL_KINDS.has(pageKind)
    ? pageKind as 'login' | 'captcha' | 'error'
    : undefined
}

/**
 * Per-session turn state for research notices. Parallel tool calls within one
 * batch are observed in completion order; thresholds are monotonic, so the
 * notice still lands once at the first call that crosses it.
 */
export class SearchProgressMonitor {
  private readonly nudgeAfterSearches: number
  private readonly stopAfterWebCalls: number
  private readonly turns = new Map<string, TurnProgress>()

  /**
   * @param nudgeAfterSearches - research rounds before the first notice.
   * @param stopAfterWebCalls - web calls before the final notice.
   */
  constructor(nudgeAfterSearches = PROGRESS_NUDGE_AFTER_SEARCHES, stopAfterWebCalls = PROGRESS_STOP_AFTER_WEB_CALLS) {
    this.nudgeAfterSearches = nudgeAfterSearches
    this.stopAfterWebCalls = stopAfterWebCalls
  }

  /** Start a clean budget for one turn. */
  startTurn(sessionId: string): void {
    this.turns.set(sessionId, emptyProgress())
  }

  /** Drop the turn state when the turn ends. */
  endTurn(sessionId: string): void {
    this.turns.delete(sessionId)
  }

  /**
   * Count one tool result and return a notice when it crosses a threshold.
   * Non-web tools, calls without an agent session, and turns already at the
   * notice cap are ignored.
   */
  observe(
    exec: Pick<ToolExecution, 'name' | 'arguments' | 'agent'>,
    result: ToolExecutionResult,
  ): UserMessage | undefined {
    if (!WEB_TOOLS.has(exec.name)) return undefined
    const session = exec.agent?.session
    if (session === undefined) return undefined
    const sessionId = String(session.id)
    const progress = this.turns.get(sessionId) ?? emptyProgress()
    this.turns.set(sessionId, progress)

    progress.webCalls++
    if (RESEARCH_TOOLS.has(exec.name)) progress.searches++

    if (progress.fetchNotices < MAX_FETCH_WALL_NOTICES) {
      const wall = fetchWallKind(result)
      if (wall !== undefined) {
        progress.fetchNotices++
        return message(FETCH_WALL_MESSAGE, `抓取到${FETCH_WALL_LABELS[wall]}页面，提醒更换来源`)
      }
    }

    let repeated = false
    for (const query of queriesOf(exec)) {
      const normalized = normalizeProgressQuery(query)
      if (progress.queries.has(normalized)) repeated = true
      progress.queries.add(normalized)
    }

    if (progress.nudges === 0 && (repeated || progress.searches >= this.nudgeAfterSearches)) {
      progress.nudges = 1
      return message(PROGRESS_ANGLE_MESSAGE, `已进行 ${progress.searches} 轮检索，提醒更换检索角度`)
    }
    if (progress.nudges === 1 && progress.webCalls >= this.stopAfterWebCalls) {
      progress.nudges = 2
      return message(PROGRESS_STOP_MESSAGE, `联网调用已达 ${progress.webCalls} 次，提醒收口作答`)
    }
    return undefined
  }
}
