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
    /** Runtime correction injected after a hedged answer arrived without a targeted evidence round. */
    'inference-guard': { kind: 'inference-guard' } & ContextFormed
  }
}

/** Corrections allowed per turn before the answer is refused. */
export const MAX_ANSWER_GUARD_RETRIES = 2

/** Page-read corrections allowed per turn before the answer is refused. */
export const MAX_RESEARCH_GUARD_RETRIES = 2

/** Evidence-round corrections allowed per turn before a hedged answer is admitted. */
export const MAX_INFERENCE_GUARD_RETRIES = 1

/** Turn failure reported when the model keeps deferring after every correction. */
export const ANSWER_GUARD_EXHAUSTED_MESSAGE = '模型多次只给出“建议调用/需要进一步验证”之类的回答，却没有实际执行工具调用；已停止本轮，请重试或更换模型。'

/** Exact instruction sent back when an answer punts to the user. */
export const ANSWER_GUARD_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你上一段回答只是建议或计划，并没有真正解决问题。请立刻执行你刚才提到的工具调用，不要直接回答用户，也不要把这条提醒当成用户反馈来回应或道歉。需要信息时重新执行 web-search 或 web-evidence（换用不同关键词、加引号、换同义词或拆分词语），或调用 web-fetch 查看正文，至少尝试两种不同来源后再给出结论。'

/** Exact instruction sent back when a cited answer has no page read behind it. */
export const RESEARCH_GUARD_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你的回答引用了网页链接，但当前会话中没有成功读取这些链接的正文。请立即调用 web-evidence（推荐，1–3 个定向 query）或 web-fetch 读取被引用的来源，再基于正文作答；不要仅凭搜索摘要引用页面。如果某个来源确实无法读取正文，必须从答案中删除该链接，只保留你已读到正文的来源，不要再次引用它。不要把这提醒当成用户反馈来回应或道歉。'

/** The one honest disclosure the prompt explicitly sanctions after failed fetches. */
const SANCTIONED_DISCLOSURE = '由于网站限制，无法获取该网页正文'

/**
 * The self-label the prompt sanctions for under-evidenced answers (“推断
 * （置信度：中）”). A final answer carrying it is the model's own admission
 * that the sources it read never contained the asked field — exactly the
 * laziness of answering from snippets, titles, and bios instead of one more
 * targeted evidence round.
 */
const INFERENCE_HEDGE_PATTERN = /推断[（(]置信度[:：]?\s*[中低]/u

/** Exact instruction sent back when a hedged answer arrives without a final evidence round. */
export const INFERENCE_GUARD_MESSAGE = '【系统规则提醒，不是用户的发言，用户没有回复你】你把带“推断”标注的回答当成了最终答案，但已读来源并没有直接给出题干所求的字段或数值。请立刻再做一轮定向取证：用「对象名 + 所求字段」类检索词换角度检索，从第三方统计页、资料页或条目详情页读取正文，再按来源原词作答。若联网工具已被禁止或新来源确实读不到，立即基于已读内容作答并保留推断标注与未核实字段说明。不要把这提醒当成用户反馈来回应或道歉。'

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
  /** Normalized URLs whose page body was actually read in this session. */
  readonly readUrls: ReadonlySet<string>
  /**
   * Normalized URLs whose fetch attempts failed. Citing these is allowed: the
   * model cannot read the body, and the prompt sanctions disclosing that.
   */
  readonly failedUrls?: ReadonlySet<string>
}

const URL_PATTERN = /https?:\/\/[^\s)\]"'<>]+/gu
const URL_TRAILING = /[\s.,;:!?，。；：！？、]+$/u

/**
 * Normalize a cited or read URL for comparison: drop trailing prose
 * punctuation and the fragment, which never changes the page body.
 *
 * @param raw - URL text as it appeared in an answer or tool argument/result.
 * @returns the normalized URL, or the trimmed input when it does not parse.
 */
export function normalizeResearchUrl(raw: string): string {
  const trimmed = raw.replace(URL_TRAILING, '')
  try {
    const url = new URL(trimmed)
    url.hash = ''
    return url.href
  } catch {
    return trimmed
  }
}

/**
 * Find the self-labeled low-confidence hedge in an answer, if any.
 *
 * @param text - visible assistant answer text.
 * @returns the matched hedge phrase, or undefined.
 */
export function findInferenceHedge(text: string): string | undefined {
  return INFERENCE_HEDGE_PATTERN.exec(proseOnly(text))?.[0]
}

/**
 * Build the user-role correction that reopens the step with an explicit order
 * to run one more targeted evidence round before a hedged answer is admitted.
 *
 * @returns the durable inbox message.
 */
export function createInferenceGuardCorrection(): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text: INFERENCE_GUARD_MESSAGE }],
    source: {
      kind: 'inference-guard',
      form: 'notice',
      summary: boundContextSummary('模型以推断标注收尾，已要求其先补一轮定向取证'),
    },
  })
}

/**
 * Detect a final answer that cites a URL after search succeeded but before
 * that URL's page body was read. An answer may legitimately mix read and
 * snippet sources, so every cited URL must have been read or must have failed;
 * a failed URL is citable only as an unavailable source, which the prompt
 * requires the model to disclose.
 *
 * @param text - visible assistant answer text.
 * @param progress - successful web search, page URLs read, and URLs that failed.
 * @returns the first cited URL without a page read or failure, or undefined.
 */
export function findUnreadCitedUrl(text: string, progress: WebResearchProgress): string | undefined {
  if (!progress.searchSucceeded) return undefined
  for (const match of proseOnly(text).matchAll(URL_PATTERN)) {
    const url = normalizeResearchUrl(match[0])
    if (progress.readUrls.has(url) || progress.failedUrls?.has(url) === true) continue
    return match[0]
  }
  return undefined
}

/**
 * Whether a final answer cites a URL whose page body was not read.
 *
 * @param text - visible assistant answer text.
 * @param progress - successful web search and page URLs read in the session.
 * @returns whether the answer cites an unread page.
 */
export function needsWebPageRead(text: string, progress: WebResearchProgress): boolean {
  return findUnreadCitedUrl(text, progress) !== undefined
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
      summary: boundContextSummary('模型引用了未读取正文的来源，已要求其先取证'),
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
