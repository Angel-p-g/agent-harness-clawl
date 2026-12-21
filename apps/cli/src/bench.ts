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
const WRAPUP_MESSAGE = '【系统提醒，不是用户的发言，用户没有回复你】评测时限即将耗尽：请立即停止调用工具，基于你已经读取到正文的来源给出最终答案。只引用你实际读取过的链接，未读取正文的链接不要写进答案。即使信息不完整也请直接作答，不要再搜索，不要再调用任何工具。'
// Never cancel an in-flight proxied LLM stream at the deadline: aborting the
// TLS request makes the runner kill the task with an HTTPS verification error.
// Instead the tool guard rejects new web calls once wrap-up starts and the turn
// finishes normally with whatever the model has already read.
const ATTACHMENT_VISION_TIMEOUT_MESSAGE = '附件视觉识别请求超时[视觉不可读]；请勿重复调用图片工具读取同一附件，立即基于 OCR 中可辨认内容、已读网页线索或题目条件给出最佳候选，并标注“推断（置信度：低）”及无法核实的字段。'
const ATTACHMENT_VISION_UNREADABLE_MESSAGE = '附件视觉识别失败[视觉不可读]；请勿重复调用图片工具读取同一附件，立即基于 OCR 中可辨认内容、已读网页线索或题目条件给出最佳候选，并标注“推断（置信度：低）”及无法核实的字段。'
/** Appended to every bench prompt: parallel batching and answer-once-found cut model rounds. */
export const BENCH_MODE_PREAMBLE = [
  '【评测模式规则】尽量在同一轮并行发出所需的全部工具调用（如搜索与抓取同时发）。',
  '尽早用 web-fetch 读取公开页面正文，不要只依赖检索摘要；web-fetch 优先抓检索结果或题干中出现的真实完整链接；如果题干给出标准号、文档编号或官网名称，且其官方规范 URL 能按通用规则直接推导，可以在同一轮与 web-search 并行抓取该官方链接核实，但不要编造与题目无关的路径。web-fetch 只用于 https:// 的公开 HTML/文本页面；PDF 等二进制资源不要用 web-fetch，页面中的图片、榜单图、图表或截图链接改用 web-image 读取，也不要抓 http:// 明文链接。',
  'web-fetch 正文被截断时，按页尾提示用同一 URL 和 start_char=<偏移> 继续读取后续正文，不要从 0 重复抓取；只有页尾说明是抓取源截断时才更换来源。',
  '不要用 web-fetch 打开搜索引擎结果页或自行拼接的站内搜索、内部 API URL；检索使用 web-search/web-evidence，读到具体来源链接后再抓正文。',
  '统计某栏目列表时，先核对面包屑和栏目标题是否与题干栏目名一致，不要用名称相近的其他栏目代替；当前列表页时间范围不覆盖题干区间时，沿站内导航或栏目索引查找同名或同级入口，并按分页或日期定位到目标时间段后再计数；跨页累计时按条目链接或标题加日期去重，不把分页边界重复出现的条目重复计数。',
  '页面正文只给出图注、图表标题而没有图片 URL 时，可调用 web-image 并传入该页面 URL 与 page=true 列出候选图片链接，再读取最相关的图片，不要把图注猜成图表数据。',
  '检索预算充足：为核实关键事实可以多读几个来源、追到原始出处正文，不要因为省预算而提前收束。',
  '作答前逐条核对题干限定条件（时间范围、统计口径、条目或编号、大小写与格式），确认所引数据正是题目所问。',
  '最终回答第一行直接给出题目要求的最小答案（按题目要求的字段、格式、单位或标签），覆盖全部必需字段，先结论后证据；不要把检索过程、方法说明或不确定说明放在开头。',
  '题干问类别、领域、行业或类型时，答案主体只写最能概括来源正文主题的具体领域名称，写成 2–6 个字的规范简体名词性短语（不要只写泛化的上位大类，不要加“领域”后缀，不要并列多个近义标签，不要照抄整行标题，也不要只取标题最前面的栏目标签而忽略正文主要议题）；繁体来源词必须转写为与题干一致的简体规范词，不得保留繁体字；繁体来源中的领域或议题名称不要只做逐字简繁转换，应按大陆规范术语意译。',
  '追查“获赞最高”或“排名第一”的条目时，必须依据明确给出排序或赞同数的来源；只有零散摘要或作者简介提到某类内容但没有排序数据时，不得将其当作最高赞结果，应继续换关键词查找带排序的页面或榜单；确实无法获取时明确说明排序未核实，不要凭简介推断具体条目。',
  '涉及中文人名、机构名、地名等专名时，必须依据包含中文原字的来源逐字核对；仅有拼音或同音候选时不要直接断言中文写法，也不要凭读音自拟中文写法去检索或作答，应改用论文英文标题、作者英文名、机构官网、教师目录或成果公示等可能同时出现中英文的来源交叉核对；已核实的中文专名不要在答案中并列未核实的同音异写，只有来源正文明确给出异写时才可提及。',
  '读图比较曲线或数值时，只统计题目要求的严格高于、低于或等于关系；两线重合、相等或无法分辨的刻度点不要计入某一方更高的集合，最终列表须逐点对照读图记录。',
  '最终回答保持简洁，只写所求结论与必要依据，不逐字复述页面中的暴力、血腥或敏感标题与描述。',
  '题目明确要求“只返回”、纯日期/数字/名称或固定格式时，最终回答只输出该答案本身，不要附加解释、证据、来源或格式外文字。',
  '证据只能支持最可能候选、或数据口径与题干不完全一致时，仍先给最佳候选并标注“推断（置信度：中/低）”，再用一句话说明未核实字段或口径差异；不要只写“无法确定”或长篇拒答，也不得编造缺失字段。',
  '抓取失败先归类再换路径：登录墙/验证码、反爬或拒绝访问、空壳页/动态渲染、超时、额度受限、页面可达但缺所需字段、附件无法辨认，分别改用其他公开来源、换检索维度或基于已读内容作答；不要重试同一失败页面或同域名其他页面，不要绕过登录、验证码或权限限制，也不要用检索摘要冒充正文。',
  '某个 URL 抓取失败（提示反爬、登录墙或动态渲染）后，不重试该域名，也不借道镜像站或存档站绕路：',
  '这类目标再抓也不会成功，只会拖慢并触发执行环境校验失败；无法绕过登录墙或权限限制时如实说明“被登录墙拦截”，改从公开接口或其他已成功来源取数。',
  '最终结论必须基于实际读到的页面正文；搜索摘要只能作为线索，引用时必须标明“仅摘要、未经正文核实”的不确定性。',
  '第三方百科等来源只能作参考，与平台主页实时字段冲突时优先平台实测字段并说明差异。',
  '若公开接口或已读正文已直接给出题干所求数值，立即作答，不再追加核实抓取；',
  '带时点限定的统计：先判断手头数据对应哪个时点；实时值与目标时点不一致时，回溯该时点的历史记录或存档数据；',
  '确实无法回溯时明确指出口径偏差，不得把实时值表述为符合题干时点。',
  '判“信息缺失”前：已换过至少 2 组关键词、读过页面正文，且对人物/机构补查其公开主页、采访、履历、背景资料等渠道交叉核实；',
  '多渠道均无可靠来源才可判定缺失。',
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
 * Tools allowed a URL equal to a task attachment image URL. Those images are
 * already fetched/OCR'd at startup or handled by attachment-vision; letting a
 * web tool fetch them again repeats the slow vision round trip in preflight.
 */
export function attachmentToolDenial(tool: string, args: unknown, attachmentUrls: ReadonlySet<string>): string | undefined {
  if (!WEB_TOOL_NAMES.has(tool)) return undefined
  const url = (args as { url?: unknown } | null | undefined)?.url
  if (typeof url !== 'string' || !attachmentUrls.has(url.trim())) return undefined
  return '该 URL 是任务附件图片，已由本地 OCR 或 attachment-vision 处理；不要再用网页/图片工具重复读取同一附件，请基于已有结果或网页检索继续作答。'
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
function benchPatch(options: BenchOptions): string {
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
    // Cloud extraction goes first: the runner's HTTPS inspection has aborted
    // tasks when the agent connected directly to some target hosts (file
    // CDNs, douyin, 36kr), while server-side scrapes only touch the provider
    // API. Firecrawl keys are exhausted (HTTP 402 zero credits until 2027-01),
    // so Tavily Extract is primary and direct HTTP stays last for pages cloud
    // readers cannot handle. Serper is the search primary; Tavily backs it up
    // for account-plan rejections, credit/quota exhaustion, and timeouts.
    id: 'web',
    config: {
      searchProvider: 'serper',
      searchFallbacks: ['tavily'],
      fetchProvider: 'tavily',
      fetchFallbacks: ['http'],
    },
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
      // _1 is the drained key; keep the newly added _2 as the primary.
      apiKeyEnv: 'SERPER_API_KEY_2',
      timeoutMs: 8_000,
    },
  }, {
    // Both _1 keys are dead (Tavily 432 exhausted, Firecrawl 402 zero credits
    // until 2027-01); the _2 keys serve everything until they drain.
    id: 'web-search-tavily',
    config: { apiKeyEnv: 'TAVILY_API_KEY_2', timeoutMs: 8_000 },
  }, {
    id: 'web-fetch-tavily',
    config: { apiKeyEnv: 'TAVILY_API_KEY_2', maxContentChars: 100_000, timeoutMs: 10_000 },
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
      fetchMaxOutputChars: 4_000,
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
  await writeFile(patchFile, benchPatch(options), 'utf8')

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
    if (needsVision) {
      let visionRetried = false
      ctx.tools.register(defineTool({
        name: 'attachment-vision',
        description: '读取任务附件图片：用视觉模型转写图片中的全部文字，并逐个描述可数物体（颜色、位置、可见特征，包括被遮挡的）后给出总数。本地 OCR 无法识别附件内容时使用它。',
        parameters: {},
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } },
          render: (_args, value) => [{ type: 'text', text: value.text }],
        },
        timeoutMs: 60_000,
        isConcurrencySafe: () => true,
        async execute() {
          try {
            return { text: await visionOutcome! }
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
          if (event.data.usage !== undefined) {
            tokensIn += event.data.usage.inputTokens
            tokensOut += event.data.usage.outputTokens
            cacheRead += event.data.usage.cacheReadTokens ?? 0
          }
          replies.push(content)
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

    const answer = redact(
      [...replies].reverse().find(reply => reply.trim().length > 0)?.trim() ?? '',
      key,
    )
    // A guard abort or a deadline cancel can end the turn without a clean
    // idle; keep the last answer the model produced instead of losing the task.
    if (answer.length === 0 && runError !== undefined) throw runError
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
