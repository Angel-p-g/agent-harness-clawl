/**
 * Detect final answers that only defer work — recommending a tool call or
 * further verification instead of performing it — and build the same-turn
 * correction that sends the model back to act.
 * @module @dsh-mini/agent-loop/answer-guard
 */

import { boundContextSummary, createUserMessage } from '@dsh-mini/llm'
import type { ContextFormed, UserMessage } from '@dsh-mini/llm'

declare module '@dsh-mini/llm' {
  interface MessageSourceMap {
    /** Runtime correction injected after an answer deferred instead of acting. */
    'answer-guard': { kind: 'answer-guard' } & ContextFormed
    /** Runtime correction injected after a cited answer arrived without reading a page. */
    'research-guard': { kind: 'research-guard' } & ContextFormed
  }
}

/** Corrections allowed per turn before the answer is refused. */
export const MAX_ANSWER_GUARD_RETRIES = 2

/** Page-read corrections allowed per turn before the answer is refused. */
export const MAX_RESEARCH_GUARD_RETRIES = 1

/** Turn failure reported when the model keeps deferring after every correction. */
export const ANSWER_GUARD_EXHAUSTED_MESSAGE = '模型多次只给出“建议调用/需要进一步验证”之类的回答，却没有实际执行工具调用；已停止本轮，请重试或更换模型。'

/** Exact instruction sent back when an answer punts to the user. */
export const ANSWER_GUARD_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你上一段回答只是建议或计划，并没有真正解决问题。请立刻执行你刚才提到的工具调用，不要直接回答用户，也不要把这条提醒当成用户反馈来回应或道歉。需要信息时重新执行 web-search 或 web-evidence（换用不同关键词、加引号、换同义词或拆分词语），或调用 web-fetch 查看正文，至少尝试两种不同来源后再给出结论。'

/** Turn failure reported when the model keeps citing search snippets without reading a page. */
export const RESEARCH_GUARD_EXHAUSTED_MESSAGE = '模型只取得搜索摘要、未读取任何网页正文，却仍坚持引用来源作答；已停止本轮，请重试或更换模型。'

/** Exact instruction sent back when a cited answer has no page read behind it. */
export const RESEARCH_GUARD_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你本轮只调用了搜索，最终回答却引用了网页链接，没有任何成功的 web-evidence 或 web-fetch 读取正文。请立即调用 web-evidence（推荐，1–3 个定向 query）或 web-fetch 读取至少一个来源，再基于正文作答；不要仅凭搜索摘要引用页面。不要把这提醒当成用户反馈来回应或道歉。'

/** The one honest disclosure the prompt explicitly sanctions after failed fetches. */
const SANCTIONED_DISCLOSURE = '由于网站限制，无法获取该网页正文'

const CODE = /(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/gu

/**
 * First-person or next-step promises: the turn ends announcing a call it never
 * made (“我将调用 web-fetch”). Always a deferral, whether or not other tools
 * already ran — a plan is not an answer.
 */
const PROMISE_PATTERNS: readonly RegExp[] = [
  /(?:我|我们)(?:将|会|要|需要|得|接下来|下一步)(?:先|再|进一步)?(?:调用|使用工具|搜索|查询|检索|核实|验证|确认|获取)/u,
  /(?:接下来|下一步)(?:我|我们)?(?:将|会|要|需要|得)?(?:调用|使用工具|搜索|查询|检索|核实|验证|确认)/u,
]

/**
 * Advice and need hedges (“建议你核实”, “需进一步验证”). Before any tool ran,
 * they are laziness and get intercepted. After real tool calls they usually
 * ride along in a substantive answer — “图片链接需进一步验证” next to the
 * fetched links — and withholding the whole answer there throws away real
 * value and restarts the loop, so they are left alone once tools acted.
 */
const ADVICE_PATTERNS: readonly RegExp[] = [
  /建议(?:你|您)?(?:立即|立刻|先|再|自行|手动|进一步)?(?:调用|使用工具|搜索|查询|检索|核实|验证|确认)/u,
  /(?:建议|推荐)(?:你|您)?(?:补充|重新|再次|进一步|继续)(?:搜索|查询|检索|核实|验证|确认)/u,
  /(?:需要|需)(?:先|再|进一步|立即|立刻)?调用/u,
  /(?:需要|需)(?:进一步|再|另行)(?:验证|查询|搜索|核实|确认|获取)/u,
  /请(?:你|您)?(?:立即|立刻|先|再|自行|手动)?(?:调用|使用工具|搜索|查询|检索|核实|验证|确认)/u,
]

/**
 * Phrases that report a failed retrieval. When the turn never executed a tool,
 * they are laziness and get intercepted; once tools actually ran they are the
 * honest outcome of failed fetches and must reach the user.
 */
const FAILURE_REPORT_PATTERNS: readonly RegExp[] = [
  /(?:未能|无法|没能|不能)(?:成功)?(?:获取|找到|查到|检索到|取得)(?:(?:相关|该|目标|更多)?(?:信息|资料|内容|详情|数据|结果|网页|网站|正文))?/u,
]

/** Strip code so snippets that merely mention a tool do not trigger the guard. */
function proseOnly(text: string): string {
  return text.replace(CODE, '')
}

export interface DeferredAnswerOptions {
  /**
   * Whether the turn already executed at least one tool call. Advice hedges
   * and failure reports are exempt then: the model acted, so hedges ride
   * along in substantive answers and failure reports are the honest outcome.
   * Only a turn that still ends on an unexecuted promise stays intercepted.
   */
  readonly toolsUsed?: boolean
}

/**
 * Find the first phrase where the answer asks for work instead of doing it.
 * The prompt-sanctioned failed-fetch disclosure is removed before matching so
 * honest failure reports do not loop.
 *
 * @param text - visible assistant answer text.
 * @param options - turn context that relaxes the advice and failure-report
 *   patterns once tools have run.
 * @returns the matched phrase, or undefined for a genuine final answer.
 */
export function findDeferredAnswer(text: string, options: DeferredAnswerOptions = {}): string | undefined {
  const prose = proseOnly(text).split(SANCTIONED_DISCLOSURE).join('')
  for (const pattern of PROMISE_PATTERNS) {
    const match = pattern.exec(prose)
    if (match !== null) return match[0]
  }
  if (options.toolsUsed === true) return undefined
  for (const pattern of ADVICE_PATTERNS) {
    const match = pattern.exec(prose)
    if (match !== null) return match[0]
  }
  for (const pattern of FAILURE_REPORT_PATTERNS) {
    const match = pattern.exec(prose)
    if (match !== null) return match[0]
  }
  return undefined
}

/** Whether the turn's web research reached a page body. */
export interface WebResearchProgress {
  /** At least one `web-search` call succeeded. */
  readonly searchSucceeded: boolean
  /** At least one `web-evidence`, `web-fetch`, or `web-browser` call succeeded. */
  readonly pageReadSucceeded: boolean
}

/**
 * Detect a final answer that cites a URL after search succeeded but before any
 * page body was read. Such an answer can only restate snippets, so it is sent
 * back once to obtain real page evidence.
 *
 * @param text - visible assistant answer text.
 * @param progress - successful web tool calls in the current turn.
 * @returns whether the answer cites a page it never read.
 */
export function needsWebPageRead(text: string, progress: WebResearchProgress): boolean {
  if (!progress.searchSucceeded || progress.pageReadSucceeded) return false
  return /https?:\/\//u.test(proseOnly(text))
}

/**
 * Build the user-role correction that reopens the step with an explicit order
 * to read page text before citing it.
 *
 * @returns the durable inbox message.
 */
export function createResearchGuardCorrection(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: RESEARCH_GUARD_MESSAGE }],
    source: {
      kind: 'research-guard',
      form: 'notice',
      summary: boundContextSummary('模型只搜索未读正文就引用来源，已要求其先取证'),
    },
  })
}

/**
 * Build the user-role correction that reopens the step with an explicit order
 * to execute the tool call the model only described.
 *
 * @param phrase - the deferred phrase that triggered the guard.
 * @returns the durable inbox message.
 */
export function createAnswerGuardCorrection(phrase: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: ANSWER_GUARD_MESSAGE }],
    source: {
      kind: 'answer-guard',
      form: 'notice',
      summary: boundContextSummary(`模型回答中只提到“${phrase}”而未执行，已要求其继续调用工具`),
    },
  })
}
