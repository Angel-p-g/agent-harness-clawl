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
function isLinkDenseBlock(element: { textContent: string | null; querySelectorAll(selector: string): ArrayLike<unknown>; querySelector(selector: string): unknown }): boolean {
  if (element.querySelector('article,main,table')) return false
  const anchors = Array.from(element.querySelectorAll('a'))
  if (anchors.length < 4) return false
  const total = visibleLength(element.textContent ?? '')
  if (total < 100) return false
  const linkChars = anchors.reduce<number>((sum, anchor) => {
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

const PAGINATION_HTML_HINT = /wp_paging|pagination|paging|pager|page[-_]?nav|下一页|上一页|尾页|rel\s*=\s*["']?next/iu
const PAGINATION_ATTR_HINT = /(?:^|[\s_-])(?:paging|pagination|pager|page[-_]?nav|pagelist|pagebar)(?:$|[\s_-])|wp_paging/iu
const PAGE_LINK_TEXT = /^(?:首页|第?一页|上一页|下一页|尾页|末页|next|prev(?:ious)?|first|last|>>|<<|[<>›‹«»]+)$/iu
const PAGE_LINK_REL = /^(?:next|prev|previous|first|last)$/iu
const PAGE_LINK_CLASS = /(?:^|[\s_-])(?:next|prev|previous|first|last|paging[-_]?jump|page[-_]?num)(?:$|[\s_-])/iu

interface DomNodeLike {
  getAttribute?: (name: string) => string | null
  textContent?: string | null
  querySelectorAll?: (selector: string) => ArrayLike<unknown>
}

function compactText(value: string | null | undefined): string {
  return (value ?? '').replace(/\u00a0/gu, ' ').replace(/\s+/gu, ' ').trim()
}

function paginationLinkLabel(node: DomNodeLike): string {
  const text = compactText(node.textContent)
  if (text.length > 0) return text
  return compactText(node.getAttribute?.('aria-label') ?? node.getAttribute?.('title'))
}

/**
 * Extract a compact, generic pagination summary from raw HTML. Sites often
 * place previous/next/total-page controls at the bottom of long list pages,
 * beyond the model-facing character cap; surfacing them at the top lets the
 * model jump directly to a later page instead of guessing URLs or crawling
 * every page. Returns undefined when no pagination controls are present.
 */
export function extractPaginationSummary(html: string, baseUrl: string): string | undefined {
  if (!PAGINATION_HTML_HINT.test(html)) return undefined
  let document: ReturnType<typeof createDocument>
  try {
    document = createDocument(html)
  } catch {
    return undefined
  }
  const roots: { node: DomNodeLike; text: string }[] = []
  for (const raw of Array.from(document.querySelectorAll('div,ul,ol,nav,section,form'))) {
    const node = raw as unknown as DomNodeLike
    const attrs = [node.getAttribute?.('id'), node.getAttribute?.('class'), node.getAttribute?.('aria-label')].join(' ')
    if (!PAGINATION_ATTR_HINT.test(attrs)) continue
    const text = compactText(node.textContent)
    if (text.length === 0 || text.length > 500) continue
    roots.push({ node, text })
  }
  roots.sort((left, right) => left.text.length - right.text.length)
  let root = roots[0]
  let summaryText = root?.text ?? ''
  let links: { label: string; url: string }[] = []
  const collectLinks = (nodes: ArrayLike<unknown>): void => {
    const seen = new Set<string>()
    for (const raw of Array.from(nodes)) {
      if (links.length >= 8) break
      const anchor = raw as unknown as DomNodeLike
      const resolved = resolveHttpUrl(anchor.getAttribute?.('href') ?? null, baseUrl)
      if (resolved === undefined || seen.has(resolved)) continue
      const label = paginationLinkLabel(anchor)
      if (label.length === 0) continue
      seen.add(resolved)
      links.push({ label: label.slice(0, 80), url: resolved })
    }
  }
  if (root === undefined) {
    const anchors = Array.from(document.querySelectorAll('a')).filter((raw) => {
      const anchor = raw as unknown as DomNodeLike
      const rel = compactText(anchor.getAttribute?.('rel'))
      const className = compactText(anchor.getAttribute?.('class'))
      const label = paginationLinkLabel(anchor)
      return PAGE_LINK_REL.test(rel) || PAGE_LINK_CLASS.test(className) || PAGE_LINK_TEXT.test(label)
    })
    if (anchors.length === 0) return undefined
    collectLinks(anchors)
    if (links.length === 0) return undefined
    return `[页面导航] ${links.map(link => `${link.label}: ${link.url}`).join(' ; ')}`
  }
  collectLinks(root.node.querySelectorAll?.('a') ?? [])
  if (summaryText.length === 0 && links.length === 0) return undefined
  const lines = [`[页面导航] ${summaryText.slice(0, 240)}`.trimEnd()]
  for (const link of links) lines.push(`- ${link.label}: ${link.url}`)
  return lines.join('\n')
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
