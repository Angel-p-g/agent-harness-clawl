/**
 * harness-bench entry: one prompt in, one `<hb_result>` block out.
 *
 * The runner launches an executable as
 * `<program> --baseurl <url> --key <key> prompt "<text>"`, reads the tagged
 * JSON from stdout, then validates the trace file and any submitted outputs.
 * The key is applied through the launch environment and never written to the
 * trace or the result.
 * @module @dsh-mini/cli/bench
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdtemp, open, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createUserMessage } from '@dsh-mini/llm'
import type { AssistantMessage, ToolResultMessage, UserMessage } from '@dsh-mini/llm'
import { SessionId } from '@dsh-mini/session'
import { defineTool } from '@dsh-mini/tools'
import {
  VISION_RESULT_CACHE,
  attachmentImageUrls,
  attachmentTextFromImages,
  isSufficientOcr,
  isAttachmentTimeout,
  loadAttachmentImages,
  visionAttachmentText,
} from './attachment-ocr.ts'
import { bootProfile, projectRoot } from './boot.ts'
import { loadDotEnv } from './env.ts'
import { splitThink } from './present.ts'

/** One parsed bench invocation. */
export interface BenchOptions {
  /** Model endpoint; requests go to `<baseurl>/chat/completions`. */
  baseurl: string
  /** Per-task credential; kept in memory and redacted from every artifact. */
  key: string
  /** The complete task prompt, preserved verbatim. */
  prompt: string
  /** Wire model id; the platform gateway decides the actual model. */
  model: string
}

/** Result JSON written between the `<hb_result>` tags. */
export interface BenchResult {
  answer: string
  outputs: { path: string; content: string }[]
  trace: string
}

const TRACE_FILE = 'dsh_trace.jsonl'
const DIAG_FILE = 'dsh-diag.jsonl'
const DEFAULT_BENCH_MODEL = 'default'
const OUTPUT_PREVIEW_CHARS = 120
/**
 * The runner kills a task at about 180 s. A web tool started just before this
 * cutoff can still run one full provider chain (search 8 s + fallback 8 s,
 * fetch 10 s + HTTP fallback 10 s = 36 s); 95 s leaves well over 40 s for the
 * final LLM answer before the runner's hard kill.
 */
export const WRAPUP_AFTER_MS = 95_000
/** Worst-case web-tool calls per task; the wrap-up guard keeps cache re-sends bounded. */
export const WEB_CALL_BUDGET = 16
const WEB_TOOL_NAMES = new Set(['web-search', 'web-fetch', 'web-evidence', 'web-extract', 'web-browser', 'web-image', 'web-paper'])
const WEB_BUDGET_MESSAGE = `联网检索预算已用完（最多 ${WEB_CALL_BUDGET} 次）。请立即停止调用工具，基于已经读取到正文的来源给出最终答案；只引用实际读过的链接。`
const WEB_DEADLINE_MESSAGE = '评测时限即将耗尽：已停止接受新的联网工具调用。请立即基于已经读取到正文的来源给出最终答案；只引用你实际读取过的链接。'
/** Decide whether a web-tool call may start at `elapsedMs` with `webCalls` spent. */
export function webToolGuardMessage(elapsedMs: number, webCalls: number): string | undefined {
  if (elapsedMs >= WRAPUP_AFTER_MS) return WEB_DEADLINE_MESSAGE
  return webCalls + 1 <= WEB_CALL_BUDGET ? undefined : WEB_BUDGET_MESSAGE
}
/** Cached start_char continuations only resend a slice of an already-read page, so they do not spend network budget. */
export function webToolCountsAgainstBudget(tool: string, args: unknown): boolean {
  if (tool !== 'web-fetch') return true
  const start = typeof args === 'object' && args !== null
    ? (args as Record<string, unknown>).start_char
    : undefined
  return !(typeof start === 'number' && Number.isInteger(start) && start > 0)
}
const WRAPUP_MESSAGE = '【系统提醒，不是用户的发言，用户没有回复你】评测时限即将耗尽：请立即停止调用工具，基于你已经读取到正文的来源给出最终答案。只引用你实际读取过的链接，未读取正文的链接不要写进答案。即使信息不完整也请直接作答，不要再搜索，不要再调用任何工具。即使没有核实到目标字段，也必须从线索中选出最可能候选并标注“推断（置信度：低）”后交出；以“无法确定”“无法作答”或仅罗列尝试过程收尾，视为没有交出答案。'
// Never cancel an in-flight proxied LLM stream at the deadline: aborting the
// TLS request makes the runner kill the task with an HTTPS verification error.
// Instead the tool guard rejects new web calls once wrap-up starts and the turn
// finishes normally with whatever the model has already read.
const ATTACHMENT_VISION_TIMEOUT_MESSAGE = '附件视觉识别请求超时[视觉不可读]；请勿重复调用图片工具读取同一附件，立即基于 OCR 中可辨认内容、已读网页线索或题目条件给出最佳候选，并标注“推断（置信度：低）”及无法核实的字段。'
const ATTACHMENT_VISION_UNREADABLE_MESSAGE = '附件视觉识别失败[视觉不可读]；请勿重复调用图片工具读取同一附件，立即基于 OCR 中可辨认内容、已读网页线索或题目条件给出最佳候选，并标注“推断（置信度：低）”及无法核实的字段。'
/** Appended to every bench prompt: parallel batching, stop-when-covered, and answer contract. */
export const BENCH_MODE_PREAMBLE = [
  '【评测模式规则】能在同一轮并行发出的工具调用（搜索、抓取、读图）一次发齐：题干含多个独立子目标（多个国家、多个指标、多个年份、多个候选）时，把每个子目标的检索或抓取合并成一批同时发出，每批可包含多个调用，不要逐个串行等结果再发下一个——串行往返是时限的最大浪费。',
  '尽早用 web-fetch 读取公开页面正文，不要只依赖检索摘要；web-fetch 只用于 https:// 的公开 HTML/文本页面；PDF 等二进制资源不要用 web-fetch，页面中的图片、榜单图、图表或截图链接改用 web-image 读取，也不要抓 http:// 明文链接。正文被截断时按页尾提示用同一 URL 和 start_char=<偏移> 继续读取，不要从 0 重复抓取。',
  '已读正文或视觉读数已覆盖题干所求时立即作答：不要为核对含义、口径或曲线细节再分页读正文或重复读图；同一图片的视觉读数最多两次，仅当两次结果矛盾或题干要求的字段没读全时才补读，读数无矛盾即采信。',
  '要"最高/最热门/排行"这类需要按指标排序的数据，而目标列表页只按最新排序时，不要分页翻找，也不要把默认排序列表页里可见的最大值当作全局最高——真正的最高值常是不在默认排序靠前位置的旧片；改用「<站点或账号名> + 指标 + 排行/统计」类检索词从第三方数据页获取排序结果，一个统计站查不到就换其他统计站或用站内按指标排序的搜索再试。排序列表与统计页通常只有标题和指标值：要作答条目的类别/领域等字段时，再打开第一名条目的详情页（或用其标题检索详情），以简介、分类标签或系列说明里的原词作答，不要只凭标题推断——凭标题给出的类别粒度常偏宽或偏移。',
  '问某人"最高赞/最热/代表作"这类指向具体作品的单项数据时，该人的简介自述只反映兴趣画像，不能当作答案来源；须定位具体作品并核对其指标值——主站被拦截时改用「人名 + 作品类型 + 高赞/热门/代表作」类检索词，从第三方汇总页或搜出的具体作品页逐条核对指标取最大值，不要由简介或账号定位推断作答。',
  'web-image 拿不准哪张图时，可传入页面 URL 与 page=true 列出候选图片链接再读最相关的一张，不要把图注猜成图表数据。',
  '题干求证的内容本身是图像（骨架、浮雕、海报、徽章、照片细节）时，不要指望词条正文页的配图恰好是它：用「对象名 + 图像类型」类检索词专门定位图源页或图库（图库、纪念地官网、 Wikimedia 类共享资源页），再用 web-image 读取目标图片本身作答。找到候选图源后，同一批并行读取最相关的图片并同时检索备用图源（同主题的图库共享页、词条内的其他图片、同一图的缩略图变体）；某张图下载慢或失败时立即换备用图源，不要串行等待一张大图耗尽取证窗口。',
  '折线图、柱状图或榜单图的数值比较题：视觉读数只是估读，优先找生成该图的数据源（配套 notebook、数据文件、正文或附录中的数值表），拿到数值表就以数值为准；只有图像时，多次读数在同一个数据点上矛盾、或某候选只出现于部分读数时，把该点单独列出并结合相邻点走势核对，不要默默取多数或丢弃候选；两线过于接近、读数差小于一格网格的点按"无法可靠区分"披露。',
  '要求输出表格或长清单（逐年、逐季、逐期数据）时，先找把全部行汇总在一张页面或一份文件里的来源（百科列表页、统计年鉴在线版、官方汇编报道），对这类长页面单次读取就传大的 max_chars 并用 start_char=<偏移> 连续读完整页再按页填表，减少往返；逐行、逐年单独检索每个单元格会耗尽检索预算，只允许为汇总页确实缺失的少数单元格单独补查。百科页正文只渲染出部分表格时，改抓同一标题的原始 wikitext（URL 加 action=raw）或站内 api.php 的 parse 接口：其中 {| 开头的表格按 | 分列逐行解析，与 [[链接|显示名]] 等标记并存，是可读数据，不要因标记噪音判为"未读到"。体量大到读不完时优先保证行覆盖：已读部分填满，未读单元格标"-"或"/"，绝不要整表放弃或只交出前几行。名录型表格先保住行再补列：交付全部已确认的行、缺的列标"-"，不要为等缺列数据而丢行；某列在当前来源中根本不存在时，换一个含该列的来源（如获奖列表页、参数页、官方案例页）补列，不要整列留空。',
  '统计门户的默认页面只有全国或汇总数值时，优先构造分维视图再取数：找页面自定义查询或地区选择器对应的 URL 参数、同站的 CSV/JSON 数据端点（把页面地址换成数据下载地址），或换用下级统计机构、统计年鉴类来源；不要拿汇总值静默顶替题目要求的分项数值。',
  '跨页计数题：按页顺序走完整日期区间，把每条的日期与标题收进一份清单，最终答案等于清单条数并复数一遍；页边界与置顶条目按日期判断归属，不要按页码位置或"每页 N 条"估算。',
  '统计"某单位发布/发文了多少条"时，来源栏目常是聚合流，混有【转发】【转载】或标注其他单位的条目：先按发布主体分组计数（该单位自发的与转发外单位的分开），最终答案给与题干措辞最匹配的一组，并用一句话注明口径（如"栏目共 N 条、该单位自行发布 M 条"）。',
  '已读正文缺题干所求字段时，从已读内容提取该对象的唯一标识符（数字 ID、注册名、编号）作为新检索词再查一轮：检索结果卡片与页面快照常带出正文未渲染的公开字段；仍缺时才判缺失。',
  '题干指名主页或资料页上的某个标注字段（所在地、年龄、认证、粉丝数等）时，以该字段的原文为准：IP属地、注册地、常住地等相似字段是不同字段，粒度（省/市）与含义都可能不同，不得互相替代；已读内容只有相似或更粗粒度的字段时，用「对象名 + 字段名」类检索词从搜索快照、第三方资料页补齐目标字段，补齐前不要把相似字段直接当答案；仍缺时才作答并注明"仅找到<相似字段>，未读到<目标字段>"。',
  '找账号主页正文：优先从检索结果里挑目标账号的主页直链（形如 <平台域名>/user/<唯一标识>，移动端常为 /share/user/ 变体）直接抓取；结果里没有目标直链时换措辞再检索——账号全名（含表情符号）、「账号名 + 主页」、或把结果中已见到的主页路径样式并入检索词；平台站内搜索页通常需要登录、只返回壳页，不要用它定位主页。',
  '答案涉及人名、地名、机构名等专有名词的中文写法时，不要由外文或拼音自行转写，用「该对象原名 + 中文名」类检索词回查中文原始出处（官网、中文媒体、署名页面）核对每个汉字；查不到中文出处才按通行译名作答并标注推断。',
  '作答前先把题干拆清：问的是哪个对象、哪个字段、什么粒度与格式，确认所引数据正是题目所问的那一项，不要答成相邻对象、相似字段或来源的整体定位；所求的是名称、类别、标签类取值时，保留来源中的原始名称（标题、简介或分类里的原词），不要替换成更宽泛或近义的词。',
  '多子条件交叉锁定一个对象时，先检索最独特、最可检索的那个子条件（专有名词、编号、罕见的年份或数值组合），用结果反查候选，再用其余子条件逐条筛选；不要先凭单一条件定下候选再为它凑证。推理链的最后一环若仍对应多个可能实体，先补一轮消歧检索对比各自的关键特征再取数，不要凭名称相似直接锁定。',
  '最终回答第一行直接给出题目要求的最小答案（按题目要求的字段、格式、单位或标签），覆盖全部必需字段，先结论后证据；只写所求结论与必要依据，不逐字复述页面中的暴力、血腥或敏感标题与描述；最终答案只输出一次，结论给出后立即结束，不要重复或换措辞再发一条相同结论。',
  '题目明确要求“只返回”、纯日期/数字/名称或固定格式时，最终回答只输出该答案本身，不要附加解释、证据、来源或格式外文字。',
  '证据只能支持最可能候选、或数据口径与题干不完全一致时，仍先给最佳候选并标注“推断（置信度：中/低）”，再用一句话说明未核实字段或口径差异；不要只写“无法确定”或长篇拒答，也不得编造缺失字段。',
  '抓取失败先归类再换路径：登录墙/验证码、反爬或拒绝访问、空壳页/动态渲染、超时、额度受限、页面可达但缺所需字段、附件无法辨认，分别改用其他公开来源、换检索维度或基于已读内容作答；不要重试同一失败页面或同域名其他页面，也不要借道镜像站或存档站绕路，无法绕过登录墙或权限限制时如实说明“被登录墙拦截”。',
  '带时点限定的统计：先判断手头数据对应哪个时点；实时值与目标时点不一致时，回溯该时点的历史记录或存档数据；确实无法回溯时明确指出口径偏差，不得把实时值表述为符合题干时点。',
  '判“信息缺失”前：已换过至少 2 组关键词、读过页面正文，且对人物/机构补查其公开主页、采访、履历、背景资料等渠道交叉核实；多渠道均无可靠来源才可判定缺失。',
  '第三方百科等来源只能作参考，与平台主页实时字段冲突时优先平台实测字段并说明差异；结论必须基于实际读到的页面正文，搜索摘要只能作为线索，引用时必须标明“仅摘要、未经正文核实”。',
].join('')

/**
 * Parse the runner's fixed invocation, or `undefined` for the ordinary CLI.
 * The prompt string is preserved exactly: spaces, quotes, and newlines stay.
 * @param argv - arguments without the executable and script path.
 */
export function parseBenchArgs(argv: readonly string[]): BenchOptions | undefined {
  if (!argv.includes('--baseurl') || !argv.includes('--key') || !argv.includes('prompt')) return undefined
  let baseurl: string | undefined
  let key: string | undefined
  let prompt: string | undefined
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--baseurl') {
      baseurl = argv[++index]
      continue
    }
    if (arg === '--key') {
      key = argv[++index]
      continue
    }
    if (arg === 'prompt') {
      prompt = argv[++index]
      continue
    }
    throw new Error(`bench mode does not accept the argument "${arg}"`)
  }
  if (baseurl === undefined || key === undefined || prompt === undefined) return undefined
  return { baseurl, key, prompt, model: process.env.DSH_BENCH_MODEL ?? DEFAULT_BENCH_MODEL }
}

/** Input preview characters for tool diagnostics. */
const TOOL_DIAG_PREVIEW_CHARS = 300

/** Append one incremental diagnostic line when the wrapper provides a log path. */
function diagBench(event: Record<string, unknown>): void {
  const file = process.env.DSH_DIAG_FILE
  if (file === undefined || file.length === 0) return
  try {
    appendFileSync(file, `${JSON.stringify({ time: new Date().toISOString(), ...event })}\n`)
  } catch {
    // Diagnostics must never break the task path.
  }
}

/**
 * Tools are denied a URL equal to a task attachment image URL. The runner's
 * OCR text ships in the prompt and the always-registered attachment-vision
 * tool serves the visual route; letting a web tool fetch the image again
 * repeats a slow download in preflight.
 */
export function attachmentToolDenial(tool: string, args: unknown, attachmentUrls: ReadonlySet<string>): string | undefined {
  if (!WEB_TOOL_NAMES.has(tool)) return undefined
  const url = (args as { url?: unknown } | null | undefined)?.url
  if (typeof url !== 'string' || !attachmentUrls.has(url.trim())) return undefined
  return '该 URL 是任务附件图片：本地 OCR 结果已在题面给出，图片的视觉内容请调用 attachment-vision 工具读取，不要用网页/图片工具重复抓取同一附件。'
}

/** Remove the per-task credential from text bound for logs, traces, or stdout. */
export function redact(text: string, key: string): string {
  return key.length === 0 ? text : text.split(key).join('***')
}

/**
 * Record one file's mtime so later runs can spot files the agent created or
 * rewrote. Hidden VCS, dependency, and tooling-state trees are skipped: the
 * runner points the task at a directory that can hold tens of thousands of
 * unrelated files, and a full walk twice cost ~28 s of the 60 s preflight.
 * @param root - the task working directory.
 * @returns relative path → mtime in milliseconds.
 */
export async function snapshotTree(root: string): Promise<Map<string, number>> {
  const seen = new Map<string, number>()
  const walk = async (dir: string): Promise<void> => {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue
        await walk(full)
      } else if (entry.isFile()) {
        const info = await stat(full).catch(() => undefined)
        if (info !== undefined) seen.set(path.relative(root, full), info.mtimeMs)
      }
    }
  }
  await walk(root)
  return seen
}

async function describeFile(file: string, relative: string): Promise<string> {
  let handle
  try {
    handle = await open(file, 'r')
  } catch {
    return `${relative}（文件不可读）`
  }
  const buffer = Buffer.alloc(4096)
  let read = 0
  try {
    read = (await handle.read(buffer, 0, buffer.length, 0)).bytesRead
  } finally {
    await handle.close()
  }
  const head = buffer.subarray(0, read)
  if (head.includes(0)) return `${relative}（二进制文件，${(await stat(file)).size} 字节）`
  const text = head.toString('utf8').replace(/\s+/gu, ' ').trim()
  return text.length === 0 ? `${relative}（空文件）` : text.slice(0, OUTPUT_PREVIEW_CHARS)
}

/**
 * Files the run created or rewrote, described briefly for the runner.
 * @param root - the task working directory.
 * @param before - snapshot taken before the agent ran.
 * @param key - credential to redact from file previews.
 */
export async function collectOutputs(
  root: string,
  before: ReadonlyMap<string, number>,
  key: string,
): Promise<BenchResult['outputs']> {
  const after = await snapshotTree(root)
  const outputs: BenchResult['outputs'] = []
  for (const [relative, mtime] of [...after].sort(([a], [b]) => a.localeCompare(b))) {
    if (relative === TRACE_FILE || relative === DIAG_FILE) continue
    if (before.get(relative) === mtime) continue
    outputs.push({ path: relative, content: redact(await describeFile(path.join(root, relative), relative), key) })
  }
  return outputs
}

function textOf(message: AssistantMessage | UserMessage): string {
  return splitThink(message.content
    .map(block => block.type === 'text' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')).text
}

function reasoningOf(message: AssistantMessage | UserMessage): string {
  return message.content
    .map(block => block.type === 'reasoning' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')
}

/**
 * Pick the submitted answer from what the model produced, so the platform
 * never receives an empty string. A max-tokens cut (a thinking model burning
 * its budget before any text block) or a reasoning-only final message yields
 * empty text blocks; the reasoning text is the model's own last content and
 * usually carries the answer table or candidate. `runError` with nothing
 * readable still throws: a crashed session should be redone, not accepted
 * with a blank.
 */
export function selectBenchAnswer(
  replies: readonly string[],
  reasonings: readonly string[],
  runError: unknown,
): string {
  const answer = [...replies].reverse().find(reply => reply.trim().length > 0)?.trim()
    ?? [...reasonings].reverse().find(text => text.trim().length > 0)?.trim()
    ?? ''
  if (answer.length === 0 && runError !== undefined) throw runError
  return answer.length === 0 ? '未能得出答案' : answer
}

function toolResultText(message: ToolResultMessage): string {
  return message.content
    .map(block => block.type === 'text' ? block.text : '')
    .filter(text => text.length > 0)
    .join('\n')
}

interface TraceRecord {
  seq: number
  turn: number
  time: number
  role: 'user' | 'assistant' | 'tool'
  content?: string
  name?: string
  arguments?: unknown
  result?: string
}

/** Build the patch that points the `openai` Chat Completions route at the runner's gateway. */
export function benchPatch(options: BenchOptions, wrapupAtMs: number): string {
  const patch = [{
    id: 'llm-openai',
    config: {
      provider: 'openai',
      providerName: 'harness-bench',
      apiKeyEnv: 'OPENAI_API_KEY',
      baseURL: options.baseurl,
      maxTokens: 8192,
      models: [{ id: options.model, name: options.model, contextWindow: 128_000 }],
    },
  }, {
    // Real bench sessions derive 64k-143k chars of history, and the platform
    // counts every re-sent cached token. Past the budget the request view
    // stubs the oldest tool results (URLs kept) until it fits 70%; the log
    // itself is untouched. The row replaces the profile row wholesale, so
    // maxParallelToolCalls is restated here. webWrapupAtMs marks the moment
    // the web-call guard starts rejecting, so evidence-seeking guards stop
    // bouncing answers they can no longer back with new evidence.
    // fetchMaxOutputChars matches web-fetch's model-requestable ceiling so a
    // bulk-table page can be pulled in one call instead of ten round trips.
    id: 'agent-loop',
    config: { maxParallelToolCalls: 8, historyCharBudget: 100_000, webWrapupAtMs: wrapupAtMs + WRAPUP_AFTER_MS },
  }, {
    // Cloud extraction goes first: the runner's HTTPS inspection has aborted
    // tasks when the agent connected directly to some target hosts (file
    // CDNs, douyin, 36kr), while server-side scrapes only touch the provider
    // API. Firecrawl succeeded 67% of fetches against Tavily Extract's 45%
    // in the 12-17 ~ 12-21 diag runs. Direct HTTP stays last for plain pages
    // and keeps the preflight direct-read path alive. Serper is the search
    // primary; Tavily backs it up.
    id: 'web',
    config: {
      searchProvider: 'serper',
      searchFallbacks: ['tavily'],
      fetchProvider: 'firecrawl',
      fetchFallbacks: ['tavily', 'http'],
    },
  }, {
    id: 'web-fetch-firecrawl',
    config: { apiKeyEnv: 'FIRECRAWL_API_KEY_3', maxContentChars: 100_000, timeoutMs: 45_000 },
  }, {
    id: 'web-fetch-tavily',
    config: { apiKeyEnv: 'TAVILY_API_KEY_3', maxContentChars: 100_000, timeoutMs: 10_000 },
  }, {
    // The platform's network inspection drops a share of direct connections
    // (rfc-editor.org sampled 200 / ETIMEDOUT / 200 seconds apart), so every
    // provider call must fail in ~10 s to leave room for a retry inside the
    // preflight's 60 s window instead of hanging at the 30 s provider default.
    id: 'web-fetch-http',
    config: {
      maxResponseBytes: 5_000_000,
      maxBodyChars: 100_000,
      timeoutMs: 10_000,
      maxRedirects: 5,
    },
  }, {
    id: 'web-fetch-jina',
    config: {
      apiKeyEnv: 'JINA_API_KEY',
      maxContentChars: 100_000,
      timeoutMs: 10_000,
    },
  }, {
    id: 'web-search-serper',
    config: {
      apiKeyEnv: 'SERPER_API_KEY_2',
      timeoutMs: 8_000,
    },
  }, {
    // Tavily _1/_2 are credit-exhausted; the _3 keys (new 2026-12-21, both
    // smoke-tested 200) serve fetch backup and search fallback.
    id: 'web-search-tavily',
    config: { apiKeyEnv: 'TAVILY_API_KEY_3', timeoutMs: 8_000 },
  }, {
    // Search tasks never read arbitrary files or extract page structures, but
    // the runner contract does include file-output questions (e.g. "write the
    // answer to answer.txt"), so write stays available.
    id: 'tool-fs',
    config: { read: false, readImage: false, write: true, edit: false },
  }, {
    id: 'subagent',
    disabled: true,
  }, {
    // Single-question runs answer within a few tool rounds; a persisted
    // checklist adds schema and per-step prompt text without improving them.
    id: 'plan',
    disabled: true,
  }, {
    id: 'tool-web',
    config: {
      search: true,
      evidence: true,
      fetch: true,
      extract: false,
      browser: false,
      image: true,
      paper: true,
      searchMaxResults: 5,
      searchSummaryMaxChars: 400,
      evidenceExcerptChars: 600,
      fetchMaxOutputChars: 20_000,
      // Tool-level budgets are metadata only; the 10 s provider timeouts above
      // bound the actual wait.
      fetchTimeoutMs: 20_000,
      searchTimeoutMs: 30_000,
    },
  }]
  return JSON.stringify(patch)
}

/**
 * Run one benchmark task and emit the result block.
 * @returns the process exit code: 0 when the result was printed, 1 on failure.
 */
export async function runBench(options: BenchOptions): Promise<number> {
  const workdir = process.cwd()
  const tracePath = path.join(workdir, TRACE_FILE)
  const { key } = options
  const start = Date.now()
  const records: TraceRecord[] = []
  let turn = 1
  const push = (record: Omit<TraceRecord, 'seq' | 'time' | 'turn'>): void => {
    records.push({ seq: records.length, turn, time: Date.now(), ...record })
  }
  push({ role: 'user', content: options.prompt })

  // Start attachment download and OCR before snapshotting or loading dotenv:
  // the runner's clock is already running, and these steps are independent.
  const logAttachment = (line: string): void => {
    process.stderr.write(`[bench] ${line}\n`)
  }
  const imageUrls = attachmentImageUrls(options.prompt)
  const attachmentUrls = new Set(imageUrls)
  // One download shared by startup OCR and the attachment-vision tool: a
  // second fetch to the signed image URL hung once and its 20 s abort tripped
  // the runner's HTTPS verification.
  const imagesPromise = imageUrls.length === 0
    ? undefined
    : loadAttachmentImages(options.prompt, logAttachment)
  const attachmentText = imagesPromise === undefined
    ? Promise.resolve(undefined)
    : imagesPromise
      .then(images => images === undefined
        ? undefined
        : attachmentTextFromImages(images, undefined, logAttachment))
      .catch(() => undefined)

  const before = await snapshotTree(workdir)
  await loadDotEnv({ cwd: projectRoot })
  await loadDotEnv()
  // The runner's credential is authoritative for this process; never sourced from a file.
  process.env.OPENAI_API_KEY = key

  // Vision is not started before OCR resolves: when OCR comes back thin, the
  // vision read starts in the background while the runtime still boots, and
  // the agent collects it through the attachment-vision tool below.
  // Vision fallback for web-image uses the runner route; the key stays in OPENAI_API_KEY.
  process.env.DSH_VISION_BASE_URL = options.baseurl
  process.env.DSH_VISION_MODEL = options.model
  let prompt = options.prompt

  const patchDir = await mkdtemp(path.join(tmpdir(), 'dsh-bench-'))
  const patchFile = path.join(patchDir, 'bench.cordis.yml')
  await writeFile(patchFile, benchPatch(options, start), 'utf8')

  let booted: Awaited<ReturnType<typeof bootProfile>> | undefined
  try {
    if (process.env.DSH_BENCH_DEBUG === '1') process.stderr.write(`[bench] prompt: ${options.prompt}\n`)
    const bootPromise = bootProfile({ profile: 'headless', patches: [patchFile] })
    const ocrText = await attachmentText
    // OCR below the sufficiency bar (for example the preflight dice card) can
    // only be rescued by the vision route. Start it as soon as OCR resolves
    // rather than waiting for the runtime boot, then expose it as a tool so
    // the agent starts while the vision read is already in flight.
    const needsVision = imageUrls.length > 0 && !isSufficientOcr(ocrText)
    let visionOutcome: Promise<string> | undefined
    const startVision = (): Promise<string> => {
      const pending = visionAttachmentText(options.prompt, {
        baseurl: options.baseurl,
        key,
        model: options.model,
        cacheDir: VISION_RESULT_CACHE,
      }, logAttachment, imagesPromise)
      // If the agent never calls the tool the rejection must stay handled.
      pending.catch(() => undefined)
      return pending
    }
    if (needsVision) visionOutcome = startVision()
    booted = await bootPromise
    const { ctx } = booted
    if (imageUrls.length > 0) {
      let visionRetried = false
      ctx.tools.register(defineTool({
        name: 'attachment-vision',
        description: '读取任务附件图片：用视觉模型转写图片中的全部文字，并逐个描述可数物体（颜色、位置、可见特征，包括被遮挡的）后给出总数。OCR 疑似噪声或缺失，或题目需要图中视觉细节（颜色、位置、物体外观）时使用它。',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        async execute() {
          if (visionOutcome === undefined) visionOutcome = startVision()
          let text = ''
          try {
            text = (await visionOutcome).trim()
          } catch (error) {
            // A timeout means the gateway is already slow; waiting a second
            // full timeout would consume the 60 s preflight budget before the
            // web fallback can run. Only upstream errors get a fresh round.
            if (isAttachmentTimeout(error)) {
              throw new Error(ATTACHMENT_VISION_TIMEOUT_MESSAGE)
            }
            if (visionRetried) throw new Error(ATTACHMENT_VISION_UNREADABLE_MESSAGE)
            visionRetried = true
            visionOutcome = startVision()
            return { text: await visionOutcome }
          }
          if (text.length > 0) return { text }
          // An empty transcription is a silent gateway failure; retry once like an error.
          if (visionRetried) throw new Error(ATTACHMENT_VISION_UNREADABLE_MESSAGE)
          visionRetried = true
          visionOutcome = startVision()
          const retried = (await visionOutcome).trim()
          if (retried.length === 0) throw new Error(ATTACHMENT_VISION_UNREADABLE_MESSAGE)
          return { text: retried }
        },
      }))
    }
    let webCalls = 0
    ctx.tools.guard((execution) => {
      const attachmentDenial = attachmentToolDenial(execution.name, execution.arguments, attachmentUrls)
      if (attachmentDenial !== undefined) return attachmentDenial
      if (!WEB_TOOL_NAMES.has(execution.name)) return undefined
      const countsAgainstBudget = webToolCountsAgainstBudget(execution.name, execution.arguments)
      const denial = webToolGuardMessage(Date.now() - start, countsAgainstBudget ? webCalls : 0)
      if (denial !== undefined) return denial
      if (countsAgainstBudget) webCalls++
      return undefined
    })
    const handle = await ctx.agents.create({
      sessionId: SessionId(`dsh-${randomUUID()}`),
      agentOptions: { provider: 'openai', model: options.model },
      meta: { cwd: workdir },
    })

    const pending = new Map<string, TraceRecord>()
    let failure: unknown
    const replies: string[] = []
    const reasonings: string[] = []
    let tokensIn = 0
    let tokensOut = 0
    let cacheRead = 0
    const offEvent = ctx.on('session/event', (session, event) => {
      if (session !== handle.agent.session) return
      switch (event.type) {
        case 'turn/start':
          turn = event.data.turn
          return
        case 'user/message':
          return
        case 'assistant/message': {
          const content = textOf(event.data.message)
          const reasoning = reasoningOf(event.data.message)
          if (event.data.usage !== undefined) {
            tokensIn += event.data.usage.inputTokens
            tokensOut += event.data.usage.outputTokens
            cacheRead += event.data.usage.cacheReadTokens ?? 0
          }
          replies.push(content)
          if (reasoning.trim().length > 0) reasonings.push(reasoning)
          push({ role: 'assistant', content })
          return
        }
        case 'tool/call': {
          let args: unknown = event.data.arguments
          try {
            args = JSON.parse(event.data.arguments)
          } catch (_rawArguments) {
            // Invalid JSON is preserved verbatim; the runner validates the line shape, not the JSON.
          }
          if (process.env.DSH_BENCH_DEBUG === '1') {
            process.stderr.write(`[bench] tool-call ${event.data.name} ${redact(JSON.stringify(args), key)}\n`)
          }
          diagBench({
            event: 'tool-start',
            name: event.data.name,
            args: redact(JSON.stringify(args), key).slice(0, TOOL_DIAG_PREVIEW_CHARS),
          })
          const record: TraceRecord = {
            seq: records.length,
            turn,
            time: Date.now(),
            role: 'tool',
            name: event.data.name,
            arguments: args,
            result: '',
          }
          records.push(record)
          pending.set(event.data.callId, record)
          return
        }
        case 'tool/result': {
          const callId = event.data.message.toolCallId
          const text = toolResultText(event.data.message)
          if (process.env.DSH_BENCH_DEBUG === '1') {
            process.stderr.write(`[bench] tool-result ${redact(text, key).slice(0, 1200)}\n`)
          }
          const record = pending.get(callId)
          diagBench({
            event: 'tool-end',
            name: record?.name ?? 'unknown',
            ...(record === undefined ? {} : { ms: Date.now() - record.time }),
          })
          if (record !== undefined) {
            record.result = text
            pending.delete(callId)
          } else {
            push({ role: 'tool', name: 'tool', arguments: {}, result: text })
          }
          return
        }
      }
    })
    const offError = ctx.on('agent/error', (payload) => {
      if (payload.agent === handle.agent) failure = payload.error
    })
    let runError: unknown
    try {
      // Thin OCR output (like the preflight dice card's ~35 noise characters)
      // is not injected; the attachment-vision note replaces it.
      if (isSufficientOcr(ocrText)) {
        prompt += `\n\n【附件图片的文字识别结果（自动 OCR，可能有个别字符误差）】\n${ocrText}`
      }
      if (needsVision) {
        prompt += '\n\n【附件图片】本地 OCR 无法识别附件图片的内容。请调用 attachment-vision 工具读取图片中的文字与可数物体，拿到结果后再继续作答。'
      } else if (imageUrls.length > 0) {
        prompt += '\n\n【附件图片】本地 OCR 可能遗漏图中的文字或视觉细节（颜色、位置、物体外观），也可能夹杂无法辨认的噪声字符。需要核对视觉细节时调用 attachment-vision 工具读取图片后再作答。'
      }
      prompt += `\n\n${BENCH_MODE_PREAMBLE}`
      handle.agent.followup(createUserMessage({
        content: [{ type: 'text', text: prompt }],
        source: { kind: 'user' },
      }))
      const elapsed = Date.now() - start
      const wrapUp = setTimeout(() => {
        if (handle.agent.status === 'idle') return
        handle.agent.steer(createUserMessage({
          content: [{ type: 'text', text: WRAPUP_MESSAGE }],
          source: { kind: 'user' },
        }))
      }, Math.max(10_000, WRAPUP_AFTER_MS - elapsed))
      try {
        await handle.agent.whenIdle()
      } catch (error) {
        runError = error
      } finally {
        clearTimeout(wrapUp)
      }
      runError ??= failure
    } finally {
      offEvent()
      offError()
      await handle.dispose()
    }

    const answer = redact(selectBenchAnswer(replies, reasonings, runError), key)
    // The reasoning fallback keeps the task submittable; note it for diagnosis.
    if (replies.every(reply => reply.trim().length === 0) && reasonings.some(text => text.trim().length > 0)) {
      process.stderr.write('dsh-mini bench: final message carried no text block; submitted reasoning text as the answer\n')
    }
    if (runError !== undefined) {
      const message = redact(runError instanceof Error ? runError.message : String(runError), key)
      process.stderr.write(`dsh-mini bench: recovered from ${message}\n`)
    }
    const trace = records.map(record => JSON.stringify(redactRecord(record, key))).join('\n')
    await writeFile(tracePath, `${trace}\n`, 'utf8')
    const outputs = await collectOutputs(workdir, before, key)
    const result: BenchResult = { answer, outputs, trace: tracePath }
    process.stdout.write(`<hb_result>\n${JSON.stringify(result, null, 2)}\n</hb_result>\n`)
    if (process.env.DSH_BENCH_DEBUG === '1') process.stderr.write(`[bench] answer: ${answer}\n`)
    process.stderr.write(`dsh-mini bench: ${((Date.now() - start) / 1000).toFixed(1)}s, ${records.length} trace records, tokens in=${tokensIn} out=${tokensOut} cache=${cacheRead}\n`)
    return 0
  } catch (error) {
    const message = redact(error instanceof Error ? error.message : String(error), key)
    process.stderr.write(`dsh-mini bench: ${message}\n`)
    return 1
  } finally {
    await rm(patchDir, { recursive: true, force: true })
    if (booted !== undefined) await booted.ctx.fiber.dispose()
  }
}

function redactRecord(record: TraceRecord, key: string): TraceRecord {
  const redacted = { ...record }
  if (typeof record.content === 'string') redacted.content = redact(record.content, key)
  if (typeof record.result === 'string') redacted.result = redact(record.result, key)
  if (record.arguments !== undefined) {
    redacted.arguments = JSON.parse(redact(JSON.stringify(record.arguments), key)) as unknown
  }
  return redacted
}
