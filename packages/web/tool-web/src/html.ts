/**
 * Shared HTML cleanup for model-facing page text: drops site chrome (navigation,
 * footers, sidebars) and link-only menu blocks before conversion or excerpting.
 * Selectors are generic HTML/ARIA constructs, not per-site rules.
 * @module @dsh-mini/tool-web/html
 */

import { createDocument } from '@mixmark-io/domino'

const SITE_CHROME_SELECTOR = [
  'script', 'style', 'noscript', 'template', 'iframe', 'object', 'embed',
  'nav', 'footer', 'aside',
  '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[role="complementary"]',
].join(',')

const BLOCK_SELECTOR = 'div,section,ul,ol,header'

function visibleLength(text: string): number {
  return text.replace(/\s+/gu, '').length
}

/** Whether a block is a menu/list of links rather than prose or a data table. */
function isLinkDenseBlock(element: { textContent: string | null; querySelectorAll(selector: string): unknown[]; querySelector(selector: string): unknown }): boolean {
  if (element.querySelector('article,main,table') !== null) return false
  const anchors = element.querySelectorAll('a')
  if (anchors.length < 4) return false
  const total = visibleLength(element.textContent ?? '')
  if (total < 100) return false
  const linkChars = anchors.reduce((sum: number, anchor) => {
    const node = anchor as { textContent?: string | null; getAttribute?: (name: string) => string | null }
    const ownText = visibleLength(node.textContent ?? '') + visibleLength(node.getAttribute?.('aria-label') ?? '')
    return sum + ownText
  }, 0)
  return linkChars >= total * 0.8
}

function resolveHttpUrl(raw: string | null, baseUrl: string): string | undefined {
  if (raw === null) return undefined
  const value = raw.trim()
  if (value.length === 0 || value.startsWith('#')) return undefined
  try {
    const resolved = new URL(value, baseUrl)
    return resolved.protocol === 'http:' || resolved.protocol === 'https:' ? resolved.toString() : undefined
  } catch {
    return undefined
  }
}

function absolutizePageUrls(
  document: ReturnType<typeof createDocument>,
  baseUrl: string,
): void {
  for (const node of Array.from(document.querySelectorAll('img'))) {
    const image = node as { getAttribute?: (name: string) => string | null; setAttribute?: (name: string, value: string) => void }
    const source = image.getAttribute?.('src') || image.getAttribute?.('data-src') || image.getAttribute?.('data-original') || null
    const resolved = resolveHttpUrl(source, baseUrl)
    if (resolved !== undefined) image.setAttribute?.('src', resolved)
  }
  for (const node of Array.from(document.querySelectorAll('a'))) {
    const anchor = node as { getAttribute?: (name: string) => string | null; setAttribute?: (name: string, value: string) => void }
    const resolved = resolveHttpUrl(anchor.getAttribute?.('href') ?? null, baseUrl)
    if (resolved !== undefined) anchor.setAttribute?.('href', resolved)
  }
}

/** Serialize HTML with obvious chrome removed; returns the input when parsing fails. */
export function stripSiteChrome(html: string, baseUrl?: string): string {
  let document: ReturnType<typeof createDocument>
  try {
    document = createDocument(html)
  } catch {
    return html
  }
  for (const node of Array.from(document.querySelectorAll(SITE_CHROME_SELECTOR))) {
    ;(node as { remove?: () => void }).remove?.()
  }
  for (const node of Array.from(document.querySelectorAll(BLOCK_SELECTOR))) {
    if (isLinkDenseBlock(node as never)) (node as { remove?: () => void }).remove?.()
  }
  if (baseUrl !== undefined) absolutizePageUrls(document, baseUrl)
  const body = document.body as { innerHTML?: string } | null | undefined
  return typeof body?.innerHTML === 'string' ? body.innerHTML : html
}
