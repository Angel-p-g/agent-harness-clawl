/**
 * Recover text from image attachments embedded in a bench task prompt.
 *
 * The runner delivers attachments as short-lived signed image URLs in markdown
 * syntax. The bench model route is text-only, so the agent cannot view them;
 * local OCR turns each card into text the model can research from.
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

/** Image URLs referenced by markdown attachments, in prompt order. */
export function attachmentImageUrls(prompt: string): string[] {
  const urls: string[] = []
  for (const match of prompt.matchAll(ATTACHMENT_IMAGE)) urls.push(match[1]!)
  return urls
}

/**
 * OCR every attached image and return a prompt section holding the text.
 * Undefined when the prompt carries no image or nothing legible was found.
 * @param prompt - the runner's task prompt.
 * @param log - diagnostic sink for a failed read; never receives credentials.
 */
export async function attachedImageText(
  prompt: string,
  log: (line: string) => void,
): Promise<string | undefined> {
  const urls = attachmentImageUrls(prompt)
  if (urls.length === 0) return undefined
  let worker: Awaited<ReturnType<typeof createWorker>> | undefined
  try {
    await mkdir(OCR_CACHE, { recursive: true })
    worker = await createWorker([...OCR_LANGUAGES], 1, {
      langPath: OCR_LANG_PATH,
      gzip: true,
      cachePath: OCR_CACHE,
    })
    const blocks: string[] = []
    for (const [index, url] of urls.entries()) {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
      if (!response.ok) throw new Error(`attachment ${index + 1} returned HTTP ${response.status}`)
      const bytes = Buffer.from(await response.arrayBuffer())
      const { data } = await worker.recognize(bytes)
      const text = data.text.replace(/[ \t]+/gu, ' ').replace(/\n{3,}/gu, '\n\n').trim()
      if (text.length > 0) blocks.push(`附件 ${index + 1}：\n${text}`)
    }
    return blocks.length === 0 ? undefined : blocks.join('\n\n')
  } catch (error) {
    log(`attachment OCR failed: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  } finally {
    await worker?.terminate()
  }
}
