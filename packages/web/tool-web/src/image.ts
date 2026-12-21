/**
 * The model-facing `web-image` tool: download an image URL from a web page,
 * run local OCR first, and fall back to a configured vision model when OCR is
 * thin or the caller asks a visual question. Network calls use soft deadlines
 * (never abort a proxied TLS request); when the local download fails, the
 * vision route can still read the original URL.
 * @module @dsh-mini/tool-web/image
 */

import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Context } from '@dsh-mini/cordis'
import { createDocument } from '@mixmark-io/domino'
import { defineTool } from '@dsh-mini/tools'
import type { GenericCallView, ToolExecution } from '@dsh-mini/tools'
import { truncateWithoutSplittingSurrogatePair } from '@dsh-mini/output-retention'
import { markPageRead, pageAlreadyRead, pageStateKey } from './fetch.ts'
import { upscalePngForVision } from './image-upscale.ts'
import { beforeTimeout, drainResponseBody, SoftTimeoutError } from './timeout.ts'
import { EXTERNAL_WEB_CONTENT_NOTICE } from './trust.ts'

const OCR_LANGUAGES = ['eng', 'chi_sim'] as const
const OCR_CACHE = path.join(homedir(), '.cache', 'dsh-mini', 'tesseract')
const OCR_LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0'
const IMAGE_MAX_BYTES = 5 * 1024 * 1024
const MAX_IMAGE_REDIRECTS = 5
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const IMAGE_FETCH_TIMEOUT_MS = 15_000
const OCR_TIMEOUT_MS = 25_000
const VISION_TIMEOUT_MS = 45_000
const VISION_MAX_TOKENS = 4096
const OCR_MIN_CHARS = 60
const MAX_IMAGE_URL_CALLS = 3
export const WEB_IMAGE_MAX_OUTPUT_CHARS = 6_000
const MAX_OUTPUT_CHARS = WEB_IMAGE_MAX_OUTPUT_CHARS
const DEFAULT_VISION_PROMPT = '请识别图片中的文字与关键视觉信息（表格、数字、图表、人物或物体），按原样转写数字和专有名词，不要编造；只输出识别结果。'
const VISION_SYSTEM_INSTRUCTION = '你是图片信息提取助手。只根据图片中实际可见的内容作答。读取数字、名称和单位时逐字核对。读取图表时先确认坐标轴范围、刻度、图例颜色以及每个整数刻度对应的数据点，再逐项比较，不要凭整体趋势猜测；两条曲线重合或被遮挡时视为相等，不要判为其中一方更高；看不清或无法分辨时明确说明不确定。直接给出简洁结论，不要输出思考过程或重复推演。'

const DEFAULT_IMAGE_QUALITY_RANK = 500
const NAMED_IMAGE_QUALITY_RANKS: Record<string, number> = {
  thumb: 100,
  thumbnail: 100,
  small: 100,
  mini: 100,
  medium: 300,
  med: 300,
  middle: 300,
  large: 600,
  big: 600,
  original: 1000,
  orig: 1000,
  raw: 1000,
  full: 1000,
}
const IMAGE_TRANSFORM_QUERY_KEYS = new Set([
  'w', 'width', 'h', 'height', 'size', 'quality', 'q', 'resize', 'fit', 'format', 'fm', 'auto', 'dpr',
  'thumbnail', 'thumb', 'x-oss-process', 'imageview2', 'imagemogr2',
])
const IMAGE_SIGNATURE_QUERY_KEYS = new Set([
  'expires', 'ssig', 'sig', 'signature', 'token', 'kid', 'policy', 'key-pair-id', 'x-amz-signature',
  'x-amz-expires', 'x-amz-security-token', 'x-amz-credential', 'x-amz-algorithm', 'x-amz-date',
])

export interface WebImageArgs {
  url: string
  prompt?: string
  /** When true, `url` is an HTML page and the tool lists candidate image URLs instead of downloading it as an image. */
  page?: boolean
}

export interface WebImageOutput {
  url: string
  method: 'ocr' | 'vision' | 'page'
  text: string
  note?: string
}

type ImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
interface DownloadedImage {
  data: Uint8Array
  mediaType: ImageMediaType
  url: string
}
interface ImageUrlState {
  calls: number
  prompts: Set<string>
  image?: DownloadedImage
  imageRank: number
}
const imageStatesByAgent = new WeakMap<object, Map<string, ImageUrlState>>()
function imageStates(agent: object): Map<string, ImageUrlState> {
  let states = imageStatesByAgent.get(agent)
  if (states === undefined) {
    states = new Map()
    imageStatesByAgent.set(agent, states)
  }
  return states
}
const pageDiscoveryStatesByAgent = new WeakMap<object, Set<string>>()
function pageDiscoveryStates(agent: object): Set<string> {
  let states = pageDiscoveryStatesByAgent.get(agent)
  if (states === undefined) {
    states = new Set()
    pageDiscoveryStatesByAgent.set(agent, states)
  }
  return states
}
export type WebImageVision = (
  image: { data?: Uint8Array; mediaType?: ImageMediaType; url: string },
  prompt: string,
) => Promise<string>

export interface WebImageDeps {
  fetch?: typeof fetch
  ocr?: (data: Uint8Array) => Promise<string>
  vision?: WebImageVision
  timeoutMs?: number
}

function sniffMediaType(data: Uint8Array, declared: string | null): ImageMediaType | undefined {
  if (data.length >= 8 && data.subarray(0, 8).every((byte, index) => byte === [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a][index])) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && Buffer.from(data.subarray(0, 3)).toString('ascii') === 'GIF') return 'image/gif'
  if (data.length >= 12 && Buffer.from(data.subarray(0, 4)).toString('ascii') === 'RIFF'
    && Buffer.from(data.subarray(8, 12)).toString('ascii') === 'WEBP') return 'image/webp'
  const type = declared?.split(';')[0]?.trim().toLowerCase()
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/webp' || type === 'image/gif') return type
  return undefined
}

export function parseWebImageArgs(raw: WebImageArgs): WebImageArgs {
  const url = raw.url?.trim()
  if (url === undefined || url === '') throw new Error('web-image requires a non-empty url')
  let parsed: URL
  try { parsed = new URL(url) } catch (_error) {
    throw new Error('web-image url must be an absolute HTTP(S) URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('web-image url must be an absolute HTTP(S) URL')
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new Error('web-image url must not embed credentials')
  }
  const prompt = raw.prompt?.trim()
  return {
    url,
    ...prompt === undefined || prompt === '' ? {} : { prompt },
    ...raw.page === true ? { page: true } : {},
  }
}

function variantSegmentRank(segment: string): number | undefined {
  const lower = segment.toLowerCase()
  const named = NAMED_IMAGE_QUALITY_RANKS[lower]
  if (named !== undefined) return named
  const dimensions = /^(\d{2,5})x(\d{2,5})$/u.exec(lower)
  if (dimensions !== null) return Number(dimensions[1])
  const width = /^w[_-]?(\d{2,5})$/u.exec(lower)
  if (width !== null) return Number(width[1])
  return undefined
}

function variantQueryRank(key: string, value: string): number {
  const lower = key.toLowerCase()
  const named = NAMED_IMAGE_QUALITY_RANKS[value.trim().toLowerCase()]
  if (named !== undefined) return named
  if (lower === 'w' || lower === 'width' || lower === 'size' || lower === 'resize' || lower === 'thumbnail') {
    const numeric = Number.parseInt(value, 10)
    if (Number.isFinite(numeric) && numeric > 0) return numeric
  }
  return 0
}

/**
 * Canonical identity and coarse resolution rank for one image URL. CDN size
 * variants (`/middle/`, `/large/`, `/original/`, width query parameters, or
 * temporary signatures) share a key so one image cannot be re-read under every
 * alias; the rank lets a later, higher-resolution alias refresh the cached
 * bytes instead of reusing a blurrier copy.
 */
export function imageVariantState(url: string): { key: string; rank: number } {
  const parsed = new URL(url)
  parsed.hash = ''
  parsed.protocol = 'https:'
  let rank = 0
  let foundVariant = false
  const segments = parsed.pathname.split('/')
  const keptSegments: string[] = []
  for (const [index, segment] of segments.entries()) {
    const segmentRank = index === 0 ? undefined : variantSegmentRank(segment)
    if (segmentRank === undefined) {
      keptSegments.push(segment)
    } else {
      foundVariant = true
      rank = Math.max(rank, segmentRank)
    }
  }
  parsed.pathname = keptSegments.join('/')
  const keptParams: [string, string][] = []
  for (const [key, value] of parsed.searchParams.entries()) {
    const lower = key.toLowerCase()
    if (IMAGE_TRANSFORM_QUERY_KEYS.has(lower)) {
      foundVariant = true
      rank = Math.max(rank, variantQueryRank(key, value))
    } else if (!IMAGE_SIGNATURE_QUERY_KEYS.has(lower)) {
      keptParams.push([key, value])
    }
  }
  keptParams.sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue))
  parsed.search = new URLSearchParams(keptParams).toString()
  return { key: parsed.toString(), rank: foundVariant ? rank : DEFAULT_IMAGE_QUALITY_RANK }
}

function proxyEnvConfigured(): boolean {
  for (const name of ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']) {
    const value = process.env[name]
    if (value !== undefined && value.trim() !== '') return true
  }
  return false
}

/**
 * Under the runner's MITM proxy, Node's global fetch tunnels even plain HTTP
 * through CONNECT, which the TLS-verifying proxy rejects. Upgrade plain HTTP
 * image URLs to HTTPS so the download stays on the TLS-verified path.
 */
function normalizeDownloadUrl(url: string): string {
  if (!proxyEnvConfigured()) return url
  const parsed = new URL(url)
  if (parsed.protocol === 'http:') {
    parsed.protocol = 'https:'
    if (parsed.port === '80') parsed.port = ''
  }
  return parsed.toString()
}

interface FetchedResource {
  data: Uint8Array
  contentType: string | null
  finalUrl: string
}

async function fetchResource(url: string, fetchImpl: typeof fetch, timeoutMs: number, label: string): Promise<FetchedResource> {
  const operation = (async () => {
    let currentUrl = url
    for (let redirects = 0; ; redirects++) {
      const requestUrl = normalizeDownloadUrl(currentUrl)
      const headers: Record<string, string> = { 'user-agent': 'dsh-mini/0.0.1' }
      try {
        headers.referer = `${new URL(requestUrl).origin}/`
      } catch {
        // URL validity is checked before fetching; keep the UA header alone.
      }
      const response = await fetchImpl(requestUrl, { redirect: 'manual', headers })
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = response.headers.get('location')
        await drainResponseBody(response)
        if (location === null) {
          throw new Error(`${label}下载失败（重定向响应 HTTP ${response.status} 缺少 Location）；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
        }
        if (redirects >= MAX_IMAGE_REDIRECTS) {
          throw new Error(`${label}下载重定向次数过多，未处理；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
        }
        const next = new URL(location, requestUrl)
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new Error(`${label}下载重定向到不支持的协议 ${next.protocol}；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
        }
        currentUrl = next.toString()
        continue
      }
      if (!response.ok) {
        await drainResponseBody(response)
        throw new Error(`${label}下载失败（HTTP ${response.status}）；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
      }
      const buffer = new Uint8Array(await response.arrayBuffer())
      if (buffer.byteLength > IMAGE_MAX_BYTES) {
        throw new Error(`${label}超过大小上限，未处理；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
      }
      return { data: buffer, contentType: response.headers.get('content-type'), finalUrl: requestUrl }
    }
  })()
  try {
    return await beforeTimeout(operation, timeoutMs, `${label}下载超时，未取得内容；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
  } catch (error) {
    if (error instanceof SoftTimeoutError) throw error
    if (error instanceof Error && error.message.includes('不要重复抓取同一 URL')) throw error
    throw new Error(`${label}下载失败：${error instanceof Error ? error.message : String(error)}；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
  }
}

function upgradedImageUrlVariants(url: string): string[] {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return []
  }
  for (const key of parsed.searchParams.keys()) {
    if (IMAGE_SIGNATURE_QUERY_KEYS.has(key.toLowerCase())) return []
  }
  const segments = parsed.pathname.split('/')
  const variants: string[] = []
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index] ?? ''
    const rank = NAMED_IMAGE_QUALITY_RANKS[segment.toLowerCase()]
    if (rank === undefined || rank >= 1000) continue
    for (const target of ['original', 'large'] as const) {
      if ((NAMED_IMAGE_QUALITY_RANKS[target] ?? 0) <= rank) continue
      const candidateSegments = [...segments]
      candidateSegments[index] = target
      const candidate = new URL(parsed.toString())
      candidate.pathname = candidateSegments.join('/')
      candidate.hash = ''
      const value = candidate.toString()
      if (value !== parsed.toString() && !variants.includes(value)) variants.push(value)
    }
  }
  return variants
}

async function downloadImage(url: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<DownloadedImage> {
  const candidates = [...upgradedImageUrlVariants(url), url]
  let lastError: unknown
  for (const candidate of candidates) {
    try {
      const resource = await fetchResource(candidate, fetchImpl, timeoutMs, '图片')
      const mediaType = sniffMediaType(resource.data, resource.contentType)
      if (mediaType === undefined) {
        lastError = new Error('该 URL 返回的不是受支持的图片（PNG/JPEG/WebP/GIF），未处理；若这是 HTML 页面可加 page=true 列出页面图片链接，或更换来源，不要重复抓取同一 URL。')
        continue
      }
      return { data: resource.data, mediaType, url: resource.finalUrl }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error('图片下载失败；请更换来源或如实告知用户，不要重复抓取同一 URL。')
}

interface PageImageCandidate {
  url: string
  caption?: string
  alt?: string
}

function cleanLabel(value: string | null | undefined): string | undefined {
  const text = (value ?? '').replace(/\s+/gu, ' ').trim()
  return text.length === 0 ? undefined : text.slice(0, 180)
}

function pageImageCandidates(html: string, baseUrl: string): PageImageCandidate[] {
  let document: ReturnType<typeof createDocument>
  try {
    document = createDocument(html)
  } catch {
    return []
  }
  const candidates = new Map<string, { candidate: PageImageCandidate; rank: number; index: number }>()
  for (const node of Array.from(document.querySelectorAll('img'))) {
    const image = node as unknown as {
      getAttribute?: (name: string) => string | null
      closest?: (selector: string) => { querySelector?: (selector: string) => { textContent?: string | null } | null } | null
    }
    const source = image.getAttribute?.('src')
      || image.getAttribute?.('data-src')
      || image.getAttribute?.('data-original')
      || image.getAttribute?.('data-lazy-src')
      || image.getAttribute?.('srcset')?.trim().split(/\s+/u)[0]
    if (source === undefined || source === null || source.startsWith('data:')) continue
    let resolved: URL
    try {
      resolved = new URL(source, baseUrl)
    } catch {
      continue
    }
    if ((resolved.protocol !== 'http:' && resolved.protocol !== 'https:')
      || resolved.username.length > 0 || resolved.password.length > 0) continue
    const variant = imageVariantState(resolved.toString())
    const figureCaption = image.closest?.('figure')?.querySelector?.('figcaption')?.textContent
    const caption = cleanLabel(figureCaption ?? image.getAttribute?.('title'))
    const alt = cleanLabel(image.getAttribute?.('alt'))
    const url = resolved.toString()
    const existing = candidates.get(variant.key)
    if (existing !== undefined) {
      if (variant.rank > existing.rank) {
        const mergedCaption = caption ?? existing.candidate.caption
        const mergedAlt = alt ?? existing.candidate.alt
        existing.candidate = {
          url,
          ...mergedCaption === undefined ? {} : { caption: mergedCaption },
          ...mergedAlt === undefined ? {} : { alt: mergedAlt },
        }
        existing.rank = variant.rank
      } else {
        if (existing.candidate.caption === undefined && caption !== undefined) existing.candidate.caption = caption
        if (existing.candidate.alt === undefined && alt !== undefined) existing.candidate.alt = alt
      }
      continue
    }
    candidates.set(variant.key, {
      candidate: {
        url,
        ...caption === undefined ? {} : { caption },
        ...alt === undefined ? {} : { alt },
      },
      rank: variant.rank,
      index: candidates.size,
    })
  }
  return Array.from(candidates.values())
    .sort((left, right) => {
      const leftLabeled = left.candidate.caption !== undefined || left.candidate.alt !== undefined ? 0 : 1
      const rightLabeled = right.candidate.caption !== undefined || right.candidate.alt !== undefined ? 0 : 1
      return leftLabeled - rightLabeled || left.index - right.index
    })
    .slice(0, 12)
    .map(item => item.candidate)
}

function formatPageCandidates(candidates: readonly PageImageCandidate[]): string {
  return candidates.flatMap((candidate, index) => {
    const lines = [`${index + 1}. ${candidate.url}`]
    if (candidate.caption !== undefined) lines.push(`   caption: ${candidate.caption}`)
    if (candidate.alt !== undefined && candidate.alt !== candidate.caption) lines.push(`   alt: ${candidate.alt}`)
    return lines
  }).join('\n')
}

async function discoverPageImages(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{ url: string; text: string }> {
  const resource = await fetchResource(url, fetchImpl, timeoutMs, '页面')
  const contentType = resource.contentType?.toLowerCase() ?? ''
  const head = new TextDecoder().decode(resource.data.subarray(0, 512)).trimStart().toLowerCase()
  const isHtml = /text\/html|application\/xhtml\+xml/u.test(contentType)
    || head.startsWith('<!doctype html')
    || head.startsWith('<html')
    || head.includes('<html')
  if (!isHtml) {
    throw new Error('该 URL 返回的不是 HTML 页面；若要读取图片请去掉 page=true，或更换来源。')
  }
  const html = new TextDecoder().decode(resource.data)
  const candidates = pageImageCandidates(html, resource.finalUrl)
  if (candidates.length === 0) {
    throw new Error('未在页面中找到可用的图片链接；请确认该 URL 是包含图片的 HTML 页面，或改用其他公开来源。')
  }
  return { url: resource.finalUrl, text: formatPageCandidates(candidates) }
}

async function defaultOcr(data: Uint8Array): Promise<string> {
  await mkdir(OCR_CACHE, { recursive: true })
  const { createWorker } = await import('tesseract.js')
  const worker = await createWorker([...OCR_LANGUAGES], 1, {
    langPath: OCR_LANG_PATH,
    gzip: true,
    cachePath: OCR_CACHE,
  })
  try {
    const { data: result } = await worker.recognize(Buffer.from(data))
    return result.text.replace(/[ \t]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim()
  } finally {
    await worker.terminate()
  }
}

function ocrVisibleChars(text: string): number {
  return text.replace(/\s+/gu, '').length
}

function stripThinkingBlocks(text: string): string {
  return text.replace(/<(think|thinking)>[\s\S]*?<\/\1>/giu, '').trim()
}

function completionText(body: unknown): string {
  const choice = (body as {
    choices?: { message?: { content?: unknown } }[]
  }).choices?.[0]
  const content = choice?.message?.content
  if (typeof content === 'string') return stripThinkingBlocks(content)
  if (Array.isArray(content)) {
    const text = content
      .map(part => {
        if (typeof part === 'string') return part
        if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
    return stripThinkingBlocks(text)
  }
  return ''
}

/** Resolve an OpenAI-compatible vision route from environment named variables. */
export function visionFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): WebImageVision | undefined {
  const explicitBase = env.DSH_VISION_BASE_URL?.trim() ?? ''
  const zhipuKey = env.ZHIPU_API_KEY?.trim() ?? ''
  const baseURL = explicitBase !== '' ? explicitBase : zhipuKey !== '' ? 'https://open.bigmodel.cn/api/paas/v4' : ''
  if (baseURL === '') return undefined
  const apiKey = explicitBase !== ''
    ? (env.DSH_VISION_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || '')
    : (env.DSH_VISION_API_KEY?.trim() || zhipuKey)
  if (apiKey === '') return undefined
  const model = env.DSH_VISION_MODEL?.trim() || (explicitBase !== '' ? 'default' : 'glm-4v-flash')
  const endpoint = `${baseURL.replace(/\/+$/u, '')}/chat/completions`
  return async (image, prompt) => {
    const imageUrl = image.data !== undefined && image.mediaType !== undefined
      ? `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`
      : image.url
    const operation = (async () => {
      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: VISION_SYSTEM_INSTRUCTION },
            {
              role: 'user',
              content: [
                { type: 'text', text: prompt },
                { type: 'image_url', image_url: { url: imageUrl } },
              ],
            },
          ],
          max_tokens: VISION_MAX_TOKENS,
          temperature: 0,
          thinking: { type: 'disabled' },
        }),
      })
      if (!response.ok) {
        await drainResponseBody(response)
        throw new Error(`视觉模型返回 HTTP ${response.status}`)
      }
      const parsed = JSON.parse(await response.text()) as {
        choices?: { finish_reason?: unknown; message?: { content?: unknown } }[]
      }
      const finishReason = parsed.choices?.[0]?.finish_reason
      if (finishReason === 'length') {
        throw new Error('视觉模型输出达到长度上限被截断，请用更短、更具体的问题重试一次')
      }
      const text = completionText(parsed)
      if (text.length === 0) throw new Error('视觉模型未返回最终回答（仅含推理内容或空内容）')
      return text
    })()
    return await beforeTimeout(operation, VISION_TIMEOUT_MS, '视觉模型请求超时')
  }
}

export async function executeWebImage(
  rawArgs: WebImageArgs,
  exec: ToolExecution,
  deps: WebImageDeps = {},
): Promise<WebImageOutput> {
  const args = parseWebImageArgs(rawArgs)
  const fetchImpl = deps.fetch ?? fetch
  const timeoutMs = deps.timeoutMs ?? IMAGE_FETCH_TIMEOUT_MS
  if (args.page === true) {
    if (exec.agent !== undefined) {
      const states = pageDiscoveryStates(exec.agent)
      const key = pageStateKey(args.url)
      if (states.has(key)) {
        throw new Error('该页面已列出过候选图片链接，请勿重复调用，请直接读取候选图片或更换来源。')
      }
      states.add(key)
    }
    const found = await discoverPageImages(args.url, fetchImpl, timeoutMs)
    return {
      url: found.url,
      method: 'page',
      text: truncateWithoutSplittingSurrogatePair(found.text, MAX_OUTPUT_CHARS),
      note: '以下是页面中的候选图片链接与图注；请选择最相关的一张，再用 web-image 传入该图片 URL 读取。',
    }
  }
  const variant = imageVariantState(args.url)
  let urlState: ImageUrlState | undefined
  if (exec.agent !== undefined) {
    const states = imageStates(exec.agent)
    urlState = states.get(variant.key)
    const promptKey = args.prompt ?? ''
    if (urlState === undefined) {
      if (pageAlreadyRead(exec.agent, args.url)) {
        throw new Error('该图片 URL 已经读取过，请勿重复抓取，请基于现有信息作答或更换来源。')
      }
      urlState = { calls: 0, prompts: new Set(), imageRank: 0 }
      states.set(variant.key, urlState)
    } else if (urlState.calls >= MAX_IMAGE_URL_CALLS || urlState.prompts.has(promptKey)) {
      throw new Error('该图片 URL（含同一图片的不同尺寸或参数变体）已经读取过，请勿重复抓取，请基于现有信息作答或更换来源。')
    }
    urlState.calls += 1
    urlState.prompts.add(promptKey)
    markPageRead(exec.agent, args.url)
  }
  const vision = deps.vision ?? visionFromEnv(process.env, fetchImpl)
  const visionPrompt = args.prompt ?? DEFAULT_VISION_PROMPT

  let image: DownloadedImage | undefined = urlState?.image
  let downloadError: unknown
  const shouldDownload = image === undefined || (urlState !== undefined && variant.rank > urlState.imageRank)
  if (shouldDownload) {
    try {
      const downloaded = await downloadImage(args.url, fetchImpl, timeoutMs)
      image = downloaded
      if (urlState !== undefined) {
        urlState.image = downloaded
        urlState.imageRank = Math.max(variant.rank, imageVariantState(downloaded.url).rank)
      }
    } catch (error) {
      if (image === undefined) downloadError = error
    }
  }

  if (image === undefined) {
    if (vision !== undefined) {
      try {
        const text = await vision({ url: args.url }, visionPrompt)
        return { url: args.url, method: 'vision', text: truncateWithoutSplittingSurrogatePair(text, MAX_OUTPUT_CHARS) }
      } catch (_visionError) {
        // report the download failure, which is the actionable cause
      }
    }
    throw downloadError instanceof Error
      ? downloadError
      : new Error('图片下载失败；请更换来源或如实告知用户，不要重复抓取同一 URL。')
  }

  const resolutionNote = imageVariantState(image.url).rank > variant.rank
    ? `已自动读取同一图片的高分辨率地址：${image.url}`
    : undefined
  const visionPayload = (() => {
    if (image.mediaType !== 'image/png') return { data: image.data, mediaType: image.mediaType, url: image.url }
    const upscaled = upscalePngForVision(image.data)
    return upscaled === undefined
      ? { data: image.data, mediaType: image.mediaType, url: image.url }
      : { data: upscaled.data, mediaType: 'image/png' as const, url: image.url }
  })()
  const withResolutionNote = (note?: string): { note?: string } => {
    const notes = [resolutionNote, note].filter((item): item is string => item !== undefined && item.length > 0)
    return notes.length === 0 ? {} : { note: notes.join('；') }
  }
  let visionError: unknown
  let visionAttempted = false
  if (vision !== undefined && args.prompt !== undefined) {
    visionAttempted = true
    try {
      const text = await vision(visionPayload, visionPrompt)
      return {
        url: args.url,
        method: 'vision',
        text: truncateWithoutSplittingSurrogatePair(text, MAX_OUTPUT_CHARS),
        ...withResolutionNote(),
      }
    } catch (error) {
      visionError = error
      // fall through to local OCR
    }
  }

  const ocr = deps.ocr ?? defaultOcr
  let ocrText = ''
  let ocrError: unknown
  try {
    ocrText = await beforeTimeout(ocr(image.data), OCR_TIMEOUT_MS, '本地 OCR 超时')
  } catch (error) {
    ocrError = error
  }

  const visionFailure = visionError === undefined
    ? undefined
    : `视觉模型未能读取（${visionError instanceof Error ? visionError.message : String(visionError)}）`
  if (ocrVisibleChars(ocrText) >= OCR_MIN_CHARS) {
    return {
      url: args.url,
      method: 'ocr',
      text: truncateWithoutSplittingSurrogatePair(ocrText, MAX_OUTPUT_CHARS),
      ...withResolutionNote(visionFailure === undefined
        ? undefined
        : `${visionFailure}，以上仅为本地 OCR 文本；若 OCR 不足以回答图表或画面问题，请说明未核实，不要猜测。`),
    }
  }
  if (vision !== undefined && !visionAttempted) {
    try {
      const text = await vision(visionPayload, visionPrompt)
      return {
        url: args.url,
        method: 'vision',
        text: truncateWithoutSplittingSurrogatePair(text, MAX_OUTPUT_CHARS),
        ...withResolutionNote(),
      }
    } catch (error) {
      visionError = error
      // keep whatever OCR produced below
    }
  }
  if (ocrText.trim().length > 0) {
    const baseNote = ocrError === undefined
      ? 'OCR 文本较少，可能不完整；请结合其他来源核实。'
      : '图片 OCR 结果较少或超时，可能不完整；请结合其他来源核实。'
    const note = visionFailure === undefined
      ? baseNote
      : `${visionFailure}，以上仅为本地 OCR 文本；${baseNote}若 OCR 不足以回答图表或画面问题，请说明未核实，不要猜测。`
    return {
      url: args.url,
      method: 'ocr',
      text: truncateWithoutSplittingSurrogatePair(ocrText, MAX_OUTPUT_CHARS),
      ...withResolutionNote(note),
    }
  }
  if (visionError !== undefined) {
    const detail = visionError instanceof Error ? visionError.message : String(visionError)
    throw new Error(`视觉识别失败：${detail}；请更换图片来源，或更换更短、更具体的问题后重试一次，不要重复同一请求。`)
  }
  if (ocrError !== undefined) {
    throw new Error(`图片 OCR 失败：${ocrError instanceof Error ? ocrError.message : String(ocrError)}；请更换来源或如实告知用户，不要重复抓取同一 URL。`)
  }
  throw new Error('图片 OCR 未识别到文字，且未配置可用的视觉模型；请更换来源或如实告知用户，不要重复抓取同一 URL。')
}

export function formatImageOutput(value: WebImageOutput, maxChars = MAX_OUTPUT_CHARS): string {
  const parts = [
    EXTERNAL_WEB_CONTENT_NOTICE,
    value.method === 'page'
      ? `# Page image candidates\n${value.url}`
      : `# Image (${value.method})\n${value.url}`,
  ]
  if (value.note !== undefined) parts.push(`说明：${value.note}`)
  parts.push(value.text)
  return truncateWithoutSplittingSurrogatePair(parts.join('\n\n'), maxChars)
}

export function presentImageCall(args: WebImageArgs): GenericCallView {
  return { card: 'generic', title: args.url, kind: 'read', rawInput: args.url }
}

export function applyWebImageTool(ctx: Context, timeoutMs: number, deps: WebImageDeps = {}): void {
  ctx.systemPrompt.section({
    name: 'tool:web-image',
    order: ctx.systemPrompt.getSectionOrder('TOOL_WEB_IMAGE'),
    text: ({ scope, toolSet }) => ctx.tools.get('web-image', scope, toolSet) === undefined
      ? ''
      : 'web-image downloads one image URL from a page and runs local OCR first, falling back to a configured vision model when OCR is thin or when you pass a visual question. Use it for charts, tables, posters, or facts visible only in an image; cite the page containing the image, not the image URL as a prose source. If fetched page text shows only a figure caption or chart title but no image URL, call web-image with that page URL and page=true to list candidate image URLs with captions, then read the most relevant image URL.',
  })
  ctx.tools.register(defineTool({
    name: 'web-image',
    description: 'Download one image URL and extract its text/content using local OCR, with a configured vision-model fallback. Use for facts shown only in an image on a page. Set page=true with an HTML page URL to list its candidate image URLs and captions when the image URL itself is unknown.',
    parameters: {
      url: { type: 'string', required: true, description: 'Absolute HTTP(S) URL of the image, or of the HTML page when page=true.' },
      prompt: { type: 'string', description: 'Optional visual question for the vision model (e.g. read a chart value or count objects).' },
      page: { type: 'boolean', description: 'When true, treat url as an HTML page and list candidate image URLs with captions instead of reading url as an image.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          method: { type: 'string', enum: ['ocr', 'vision', 'page'], required: true },
          text: { type: 'string', required: true },
          note: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: formatImageOutput(value as WebImageOutput) }],
    },
    timeoutMs,
    isConcurrencySafe: () => true,
    async execute(rawArgs, exec) {
      return await executeWebImage(rawArgs as WebImageArgs, exec, deps)
    },
    presentCall: presentImageCall,
  }))
}
