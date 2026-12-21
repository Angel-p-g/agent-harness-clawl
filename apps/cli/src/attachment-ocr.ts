/**
 * Recover text from image attachments embedded in a bench task prompt.
 *
 * The runner delivers attachments as short-lived signed image URLs in markdown
 * syntax. Local OCR runs first: text-clue cards transcribe reliably and cost
 * no model tokens. A vision-capable route is the fallback for images OCR
 * cannot read or reads too thinly (for example, counting dice); the bench
 * entry exposes it as the on-demand `attachment-vision` tool instead of
 * blocking startup on the round trip.
 * @module @dsh-mini/cli/attachment-ocr
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

const ATTACHMENT_IMAGE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gu
const OCR_LANGUAGES = ['eng', 'chi_sim'] as const
const OCR_CACHE = path.join(homedir(), '.cache', 'dsh-mini', 'tesseract')
const OCR_RESULT_CACHE = path.join(homedir(), '.cache', 'dsh-mini', 'ocr')
const OCR_RESULT_CACHE_VERSION = 'v1'
export const VISION_RESULT_CACHE = path.join(homedir(), '.cache', 'dsh-mini', 'vision')
const VISION_RESULT_CACHE_VERSION = 'v2'
const OCR_LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0'
const IMAGE_FETCH_TIMEOUT_MS = 20_000
const VISION_TIMEOUT_MS = 25_000
/** Gateway 5xx bursts hit the preflight's first model call too; the vision
 *  read must retry instead of caching a transient failure for the whole task. */
const VISION_RETRY_DELAYS_MS = [500, 1_000] as const
/** OCR output below this many visible characters triggers the vision pre-pass.
 *  The preflight dice image OCRs to ~35 characters of pure noise, so the bar
 *  must stay well above that; real clue cards transcribe hundreds. */
const OCR_MIN_CHARS = 60
const VISION_MAX_TOKENS = 4096
const VISION_PROMPT = [
  '请完整转写图片中的所有文字，保留数字、编号、日期、专有名词和表格结构。',
  '如果图片中有可以计数的物体（如骰子、球、人物等），请逐个列出每个物体的颜色、位置和可见特征，包括被其他物体部分遮挡的、位于下方或画面边缘的，然后再给出总数。',
  '不要凭第一眼估计数量，也不要漏掉被遮挡或位于画面边缘的物体。',
  '不要仅凭颜色偏黄/偏绿或表面略模糊就把物体判为倒影：只有沿垂直方向明显拉伸、变形且没有独立立方体轮廓的镜像才算倒影；有独立立体轮廓和清晰点数的物体应计为独立物体。',
  '给出总数前，请再次复查被前景物体遮挡以及容易与倒影混淆的物体。',
  '只输出转写和必要描述，不要解释，不要省略数字。',
].join('')

/** Route information needed for the vision pre-pass. */
export interface AttachmentVisionOptions {
  /** Chat Completions base URL, without the trailing `/chat/completions`. */
  baseurl: string
  /** Runner-provided credential; never logged. */
  key: string
  /** Model id used for the bench route. */
  model: string
  /** Content-addressed cache directory for successful downloaded-image reads. */
  cacheDir?: string
}

type AttachmentMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** A downloaded attachment image with the bytes OCR and vision need. */
export interface AttachmentImage {
  data: Buffer
  mediaType: AttachmentMediaType
  name: string
}

/** Deadline expiry for a local wait; the network request itself keeps running. */
class SoftTimeoutError extends Error {
  override name = 'TimeoutError'
}

/** Upstream HTTP failure, kept distinct from timeouts so retries stay bounded. */
class AttachmentHttpError extends Error {
  constructor(index: number, readonly status: number) {
    super(`attachment ${index + 1} returned HTTP ${status}`)
  }
}

/** Whether an attachment read stopped at a local deadline rather than an upstream error. */
export function isAttachmentTimeout(error: unknown): boolean {
  return error instanceof SoftTimeoutError
}

/** Image URLs referenced by markdown attachments, in prompt order. */
export function attachmentImageUrls(prompt: string): string[] {
  const urls: string[] = []
  for (const match of prompt.matchAll(ATTACHMENT_IMAGE)) urls.push(match[1]!)
  return urls
}

/** Identify a raster format from its magic bytes, ignoring the declared type. */
function sniffMediaType(data: Buffer, declared: string | null): AttachmentMediaType | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 6 && data.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif'
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  const type = declared?.split(';')[0]?.trim().toLowerCase()
  if (type === 'image/png' || type === 'image/jpeg' || type === 'image/webp' || type === 'image/gif') return type
  return undefined
}

/**
 * Stop waiting for an operation after a deadline without cancelling it.
 * Aborting an established proxied TLS request has made the runner terminate
 * the task with an HTTPS verification error, so the abandoned operation keeps
 * running and its settlement is observed (never an unhandled rejection).
 */
function beforeTimeout<T>(operation: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new SoftTimeoutError(message))
    }, timeoutMs)
    operation.then(
      (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

/** Fetch and decode one image without wiring a timeout abort into the request. */
async function fetchImage(url: string, index: number): Promise<AttachmentImage> {
  const operation = (async () => {
    const response = await fetch(url)
    const data = Buffer.from(await response.arrayBuffer())
    if (!response.ok) throw new AttachmentHttpError(index, response.status)
    const mediaType = sniffMediaType(data, response.headers.get('content-type'))
    if (mediaType === undefined) throw new Error(`attachment ${index + 1} is not a supported image`)
    return { data, mediaType, name: `attachment-${index + 1}` }
  })()
  return await beforeTimeout(
    operation,
    IMAGE_FETCH_TIMEOUT_MS,
    `attachment ${index + 1} download timed out after ${IMAGE_FETCH_TIMEOUT_MS}ms`,
  )
}

/**
 * Download every attachment. One transient 5xx must not blind the whole task
 * (the preflight dice card 502'd once), so each URL gets a second attempt after
 * a short delay; a timeout skips the retry and lets the caller fall back.
 */
async function downloadImages(urls: readonly string[]): Promise<AttachmentImage[]> {
  const images: AttachmentImage[] = []
  for (const [index, url] of urls.entries()) {
    let image: AttachmentImage
    try {
      image = await fetchImage(url, index)
    } catch (error) {
      if (error instanceof SoftTimeoutError) throw error
      await new Promise(resolve => setTimeout(resolve, 2_000))
      image = await fetchImage(url, index)
    }
    images.push(image)
  }
  return images
}

/** Download the prompt's attachment images, logging and swallowing failures. */
export async function loadAttachmentImages(
  prompt: string,
  log: (line: string) => void,
): Promise<AttachmentImage[] | undefined> {
  const urls = attachmentImageUrls(prompt)
  if (urls.length === 0) return undefined
  try {
    return await downloadImages(urls)
  } catch (error) {
    log(`attachment read failed: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/** Extract the visible text from one Chat Completions response body. */
function completionText(body: unknown): string {
  const choice = (body as {
    choices?: { message?: { content?: unknown; reasoning_content?: unknown } }[]
  }).choices?.[0]
  const content = choice?.message?.content
  if (typeof content === 'string' && content.trim().length > 0) return content.trim()
  if (Array.isArray(content)) {
    const text = content
      .map(part => {
        if (typeof part === 'string') return part
        if (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string') return part.text
        return ''
      })
      .join('')
      .trim()
    if (text.length > 0) return text
  }
  // A reasoning model that spends its whole budget thinking emits an empty
  // answer channel; the reasoning still carries what we asked for.
  const reasoning = choice?.message?.reasoning_content
  return typeof reasoning === 'string' ? reasoning.trim() : ''
}

/** Ask the bench route to transcribe and describe one image. */
async function visionCall(
  content: unknown[],
  options: AttachmentVisionOptions,
): Promise<string> {
  const url = `${options.baseurl.replace(/\/+$/u, '')}/chat/completions`
  for (let attempt = 0; ; attempt += 1) {
    let result: { status: number; ok: boolean; text: string }
    try {
      const operation = (async () => {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.key}`,
          },
          body: JSON.stringify({
            model: options.model,
            messages: [{ role: 'user', content }],
            max_tokens: VISION_MAX_TOKENS,
            temperature: 0,
            // The gateway's thinking channel can consume the whole budget and leave
            // the answer empty, or run past the runner's deadline; this task is
            // transcription and counting, so answer directly.
            thinking: { type: 'disabled' },
          }),
        })
        const text = await response.text()
        return { status: response.status, ok: response.ok, text }
      })()
      result = await beforeTimeout(
        operation,
        VISION_TIMEOUT_MS,
        `vision request timed out after ${VISION_TIMEOUT_MS}ms`,
      )
    } catch (error) {
      const timedOut = error instanceof SoftTimeoutError
      if (timedOut || attempt >= VISION_RETRY_DELAYS_MS.length) throw error
      await new Promise(resolve => setTimeout(resolve, VISION_RETRY_DELAYS_MS[attempt]))
      continue
    }
    if (!result.ok) {
      const transient = result.status >= 500 || result.status === 429
      if (transient && attempt < VISION_RETRY_DELAYS_MS.length) {
        await new Promise(resolve => setTimeout(resolve, VISION_RETRY_DELAYS_MS[attempt]))
        continue
      }
      throw new Error(`vision model returned HTTP ${result.status}`)
    }
    const text = completionText(JSON.parse(result.text))
    if (text.length === 0) throw new Error('vision model returned no text')
    return text
  }
}

/** Content-addressed cache key for one vision transcription. */
export function visionCacheKey(data: Uint8Array, model: string): string {
  return createHash('sha256')
    .update(VISION_RESULT_CACHE_VERSION)
    .update('\0')
    .update(VISION_PROMPT)
    .update('\0')
    .update(model)
    .update('\0')
    .update(data)
    .digest('hex')
}

async function visionImageText(
  image: AttachmentImage,
  options: AttachmentVisionOptions,
): Promise<string> {
  const cacheDir = options.cacheDir
  const key = cacheDir === undefined ? undefined : visionCacheKey(image.data, options.model)
  if (cacheDir !== undefined && key !== undefined) {
    try {
      const cached = await readFile(path.join(cacheDir, `${key}.txt`), 'utf8')
      if (cached.trim().length > 0) return cached
    } catch {
      // A cache miss falls through to the vision call.
    }
  }
  const dataUrl = `data:${image.mediaType};base64,${image.data.toString('base64')}`
  const text = await visionCall([
    { type: 'text', text: VISION_PROMPT },
    { type: 'image_url', image_url: { url: dataUrl } },
  ], options)
  if (cacheDir !== undefined && key !== undefined && text.length > 0) {
    try {
      await mkdir(cacheDir, { recursive: true })
      await writeFile(path.join(cacheDir, `${key}.txt`), text, 'utf8')
    } catch {
      // Failing to persist a cache entry must never fail the task.
    }
  }
  return text
}

/** Gateway-side read: the model fetches the image URL itself when the local download failed. */
async function visionImageUrl(
  url: string,
  options: AttachmentVisionOptions,
): Promise<string> {
  return visionCall([
    { type: 'text', text: VISION_PROMPT },
    { type: 'image_url', image_url: { url } },
  ], options)
}

/** Whether an OCR result carries enough visible characters to trust without the vision route. */
export function isSufficientOcr(text: string | undefined): boolean {
  return text !== undefined && text.replace(/\s+/gu, '').length >= OCR_MIN_CHARS
}

/**
 * Read every attached image with the vision route: reuse a download already
 * started at startup, otherwise download locally, and when the local download
 * fails hand the original URL to the gateway-side model. The model-facing
 * `attachment-vision` tool serves this on demand so the bench entry does not
 * block startup on a slow vision round-trip.
 * @param prepared - shared startup download promise; undefined means download here.
 * @returns The combined transcription; throws when nothing readable came back.
 */
export async function visionAttachmentText(
  prompt: string,
  vision: AttachmentVisionOptions,
  log: (line: string) => void,
  prepared?: Promise<AttachmentImage[] | undefined>,
): Promise<string> {
  const urls = attachmentImageUrls(prompt)
  if (urls.length === 0) throw new Error('prompt has no attachment images')
  let images: AttachmentImage[] | undefined
  if (prepared !== undefined) {
    images = await prepared
  } else {
    try {
      images = await downloadImages(urls)
    } catch (error) {
      log(`attachment read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (images === undefined) {
    const urlTexts = await Promise.all(urls.map(url => visionImageUrl(url, vision)))
    const text = renderSections(urlTexts)
    if (text === undefined) throw new Error('vision model returned no text')
    return text
  }
  const texts = await Promise.all(images.map(image => visionImageText(image, vision)))
  const text = renderSections(texts)
  if (text === undefined) throw new Error('vision model returned no text')
  return text
}

/** Content-addressed cache key for one OCR transcription. */
export function ocrCacheKey(data: Uint8Array): string {
  return createHash('sha256')
    .update(OCR_RESULT_CACHE_VERSION)
    .update('\0')
    .update(OCR_LANGUAGES.join(','))
    .update('\0')
    .update(data)
    .digest('hex')
}

function normalizeOcrText(text: string): string {
  return text.replace(/[ \t]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim()
}

/** Transcribe every image with local OCR, reusing cached results by content hash. */
async function ocrImages(
  images: readonly AttachmentImage[],
  cacheDir = OCR_RESULT_CACHE,
): Promise<string[]> {
  const keys = images.map(image => ocrCacheKey(image.data))
  const texts: (string | undefined)[] = []
  const missing: number[] = []
  for (const [index, key] of keys.entries()) {
    let cached: string | undefined
    try {
      cached = await readFile(path.join(cacheDir, `${key}.txt`), 'utf8')
    } catch {
      // Cache misses and unreadable entries both fall back to local OCR.
    }
    if (cached === undefined) missing.push(index)
    else texts[index] = cached
  }
  if (missing.length > 0) {
    await mkdir(OCR_CACHE, { recursive: true })
    await mkdir(cacheDir, { recursive: true })
    // Load the OCR engine only on a cache miss; cache hits stay on the fast path.
    const { createWorker } = await import('tesseract.js')
    const worker = await createWorker([...OCR_LANGUAGES], 1, {
      langPath: OCR_LANG_PATH,
      gzip: true,
      cachePath: OCR_CACHE,
    })
    try {
      for (const index of missing) {
        const image = images[index]!
        const { data } = await worker.recognize(image.data)
        const text = normalizeOcrText(data.text)
        texts[index] = text
        await writeFile(path.join(cacheDir, `${keys[index]!}.txt`), text, 'utf8').catch(() => undefined)
      }
    } finally {
      await worker.terminate()
    }
  }
  return texts.map(text => text ?? '')
}

/**
 * Recover text from every attached image and return a prompt section holding it.
 * Undefined when the prompt carries no image or nothing legible was found.
 * @param prompt - the runner's task prompt.
 * @param vision - route and credential for the vision pre-pass; omitted = OCR only.
 * @param log - diagnostic sink for a failed read; never receives credentials.
 */
export async function attachedImageText(
  prompt: string,
  vision: AttachmentVisionOptions | undefined,
  log: (line: string) => void,
): Promise<string | undefined> {
  const urls = attachmentImageUrls(prompt)
  if (urls.length === 0) return undefined
  let images: AttachmentImage[]
  try {
    images = await downloadImages(urls)
  } catch (error) {
    log(`attachment read failed: ${error instanceof Error ? error.message : String(error)}`)
    // The gateway can fetch the image itself when the local download failed;
    // a blind task (no dice count, no clue text) cannot pass at all.
    if (vision === undefined) return undefined
    try {
      const urlTexts = await Promise.all(urls.map(url => visionImageUrl(url, vision)))
      return renderSections(urlTexts)
    } catch (urlError) {
      log(`vision fallback failed: ${urlError instanceof Error ? urlError.message : String(urlError)}`)
      return undefined
    }
  }

  return attachmentTextFromImages(images, vision, log)
}

/** OCR downloaded images and fall back to the vision route when the result is too thin. */
export async function attachmentTextFromImages(
  images: readonly AttachmentImage[],
  vision: AttachmentVisionOptions | undefined,
  log: (line: string) => void,
  ocrCacheDir?: string,
): Promise<string | undefined> {
  let texts: (string | undefined)[] | undefined
  // OCR first: text-clue cards transcribe reliably and cost no model tokens;
  // the vision route is reserved for images OCR cannot read (for example,
  // counting dice) or transcribes too little of.
  try {
    texts = await ocrImages(images, ocrCacheDir)
  } catch (error) {
    log(`attachment OCR failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const ocrChars = (texts ?? []).join('').replace(/\s+/gu, '').length
  if ((texts === undefined || ocrChars < OCR_MIN_CHARS) && vision !== undefined) {
    try {
      texts = await Promise.all(images.map(image => visionImageText(image, vision)))
    } catch (error) {
      log(`vision attachment read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (texts === undefined) return undefined
  return renderSections(texts)
}

/** Compose the per-attachment prompt section; empty entries are dropped. */
function renderSections(texts: readonly (string | undefined)[]): string | undefined {
  const blocks: string[] = []
  for (const [index, text] of texts.entries()) {
    if (text !== undefined && text.length > 0) blocks.push(`附件 ${index + 1}：\n${text}`)
  }
  return blocks.length === 0 ? undefined : blocks.join('\n\n')
}
