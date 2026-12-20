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

import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { createWorker } from 'tesseract.js'

const ATTACHMENT_IMAGE = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/gu
const OCR_LANGUAGES = ['eng', 'chi_sim'] as const
const OCR_CACHE = path.join(homedir(), '.cache', 'dsh-mini', 'tesseract')
const OCR_LANG_PATH = 'https://tessdata.projectnaptha.com/4.0.0'
const IMAGE_FETCH_TIMEOUT_MS = 20_000
const VISION_TIMEOUT_MS = 25_000
/** Gateway 5xx bursts hit the preflight's first model call too; the vision
 *  read must retry instead of caching a transient failure for the whole task. */
const VISION_RETRY_DELAYS_MS = [1_000, 2_000] as const
/** OCR output below this many visible characters triggers the vision pre-pass.
 *  The preflight dice image OCRs to ~35 characters of pure noise, so the bar
 *  must stay well above that; real clue cards transcribe hundreds. */
const OCR_MIN_CHARS = 60
const VISION_MAX_TOKENS = 4096
const VISION_PROMPT = [
  '请完整转写图片中的所有文字，保留数字、编号、日期、专有名词和表格结构。',
  '如果图片中有可以计数的物体（如骰子、球、人物等），请逐个列出每个物体的颜色、位置和可见特征，包括被其他物体部分遮挡的，然后再给出总数。',
  '不要凭第一眼估计数量，也不要漏掉被遮挡或位于画面边缘的物体。',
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
}

type AttachmentMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

interface AttachmentImage {
  data: Buffer
  mediaType: AttachmentMediaType
  name: string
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
 * Download every attachment directly. One transient 5xx must not blind the
 * whole task (the preflight dice card 502'd once), so each URL gets a second
 * attempt after a short delay before the failure surfaces.
 */
async function downloadImages(urls: readonly string[]): Promise<AttachmentImage[]> {
  const images: AttachmentImage[] = []
  for (const [index, url] of urls.entries()) {
    let response: Response
    try {
      response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`attachment ${index + 1} returned HTTP ${response.status}`)
    } catch (error) {
      await new Promise(resolve => setTimeout(resolve, 2_000))
      response = await fetch(url, { signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS) })
      if (!response.ok) throw new Error(`attachment ${index + 1} returned HTTP ${response.status}`)
    }
    const data = Buffer.from(await response.arrayBuffer())
    const mediaType = sniffMediaType(data, response.headers.get('content-type'))
    if (mediaType === undefined) throw new Error(`attachment ${index + 1} is not a supported image`)
    images.push({ data, mediaType, name: `attachment-${index + 1}` })
  }
  return images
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
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${options.key}`,
        },
        body: JSON.stringify({
          model: options.model,
          messages: [{ role: 'user', content }],
          max_tokens: VISION_MAX_TOKENS,
          // The gateway's thinking channel can consume the whole budget and leave
          // the answer empty, or run past the runner's deadline; this task is
          // transcription and counting, so answer directly.
          thinking: { type: 'disabled' },
        }),
        signal: AbortSignal.timeout(VISION_TIMEOUT_MS),
      })
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
      if (timedOut || attempt >= VISION_RETRY_DELAYS_MS.length) throw error
      await new Promise(resolve => setTimeout(resolve, VISION_RETRY_DELAYS_MS[attempt]))
      continue
    }
    if (!response.ok) {
      const transient = response.status >= 500 || response.status === 429
      if (transient && attempt < VISION_RETRY_DELAYS_MS.length) {
        await response.body?.cancel()
        await new Promise(resolve => setTimeout(resolve, VISION_RETRY_DELAYS_MS[attempt]))
        continue
      }
      throw new Error(`vision model returned HTTP ${response.status}`)
    }
    const text = completionText(await response.json())
    if (text.length === 0) throw new Error('vision model returned no text')
    return text
  }
}

async function visionImageText(
  image: AttachmentImage,
  options: AttachmentVisionOptions,
): Promise<string> {
  const dataUrl = `data:${image.mediaType};base64,${image.data.toString('base64')}`
  return visionCall([
    { type: 'text', text: VISION_PROMPT },
    { type: 'image_url', image_url: { url: dataUrl } },
  ], options)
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
 * Read every attached image with the vision route: download first, and when the
 * local download fails, hand the original URL to the gateway-side model. The
 * model-facing `attachment-vision` tool serves this on demand so the bench
 * entry does not block startup on a slow vision round-trip.
 * @returns The combined transcription; throws when nothing readable came back.
 */
export async function visionAttachmentText(
  prompt: string,
  vision: AttachmentVisionOptions,
  log: (line: string) => void,
): Promise<string> {
  const urls = attachmentImageUrls(prompt)
  if (urls.length === 0) throw new Error('prompt has no attachment images')
  let images: AttachmentImage[]
  try {
    images = await downloadImages(urls)
  } catch (error) {
    log(`attachment read failed: ${error instanceof Error ? error.message : String(error)}`)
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

/** Transcribe every image with local OCR as a fallback. */
async function ocrImages(images: readonly AttachmentImage[]): Promise<string[]> {
  await mkdir(OCR_CACHE, { recursive: true })
  const worker = await createWorker([...OCR_LANGUAGES], 1, {
    langPath: OCR_LANG_PATH,
    gzip: true,
    cachePath: OCR_CACHE,
  })
  try {
    const texts: string[] = []
    for (const image of images) {
      const { data } = await worker.recognize(image.data)
      texts.push(data.text.replace(/[ \t]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim())
    }
    return texts
  } finally {
    await worker.terminate()
  }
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

  let texts: (string | undefined)[] | undefined
  // OCR first: text-clue cards transcribe reliably and cost no model tokens;
  // the vision route is reserved for images OCR cannot read (for example,
  // counting dice) or transcribes too little of.
  try {
    texts = await ocrImages(images)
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
